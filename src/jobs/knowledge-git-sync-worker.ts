#!/usr/bin/env node
/**
 * Knowledge git-sync worker
 *
 * Runs inside a Kubernetes CronJob (or its post-install/post-upgrade hook
 * Job) and replaces the external GitKnowledgeSource controller, which
 * silently ingests every document with zero chunks despite reporting
 * success. Clones a repo, ingests every matching markdown file under a base
 * path, and removes chunks for files no longer present upstream.
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { ConsoleLogger, LogLevel, Logger } from '../core/error-handling';
import { PluginManager } from '../core/plugin-manager';
import { initializePluginRegistry } from '../core/plugin-registry';
import { cloneRepo } from '../core/git-utils';
import { ingestKnowledgeDocument, deleteChunksByUri } from '../core/knowledge-ingestion';
import { listKnowledgeBaseDocuments } from '../tools/manage-knowledge';
import { extractFrontmatter } from '../core/frontmatter';

export interface KnowledgeGitSyncConfig {
  repoUrl: string;
  branch: string;
  basePath: string;
  sourceIdentifier: string;
  requestId: string;
}

export interface KnowledgeGitSyncSummary {
  sourceIdentifier: string;
  filesProcessed: number;
  /** Of `filesProcessed`, the files whose active version already held them: nothing was written (GitHub issue #264). */
  filesUnchanged: number;
  filesFailed: number;
  chunksCreated: number;
  documentsDeleted: number;
  errors: Array<{ uri: string; error: string }>;
}

/**
 * Builds the same URI format the (buggy) GitKnowledgeSource controller used,
 * so re-syncing recognizes/upserts already-ingested documents instead of
 * duplicating them.
 */
export function buildDocumentUri(repoUrl: string, branch: string, relativePath: string): string {
  const cleanRepoUrl = repoUrl.replace(/\.git$/, '').replace(/\/$/, '');
  const cleanRelativePath = relativePath.split(path.sep).join('/');
  return `${cleanRepoUrl}/blob/${branch}/${cleanRelativePath}`;
}

// Navigation/meta files (OKF's kb-index type, and plain README docs) — not KB concept
// content, so they're excluded from ingestion to avoid diluting semantic search with
// schema tables and directory listings instead of actual location/service/spec data.
const INGESTION_EXCLUDED_FILENAMES = new Set(['readme.md', 'index.md']);

/**
 * Recursively collects every `.md` file under rootDir except navigation/meta files
 * (README.md, index.md — case-insensitive), sorted for deterministic ordering.
 */
export function collectMarkdownFiles(rootDir: string): string[] {
  const results: string[] = [];

  function walk(dir: string): void {
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(fullPath);
      } else if (
        entry.isFile() &&
        entry.name.toLowerCase().endsWith('.md') &&
        !INGESTION_EXCLUDED_FILENAMES.has(entry.name.toLowerCase())
      ) {
        results.push(fullPath);
      }
    }
  }

  if (fs.existsSync(rootDir)) {
    walk(rootDir);
  }

  return results.sort();
}

function extractErrorMessage(result: { error?: { message?: string } | string }): string {
  if (!result.error) return 'Unknown ingest error';
  return typeof result.error === 'string' ? result.error : result.error.message || 'Unknown ingest error';
}

export async function runKnowledgeGitSync(
  config: KnowledgeGitSyncConfig,
  logger: Logger
): Promise<KnowledgeGitSyncSummary> {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kb-git-sync-'));

  const summary: KnowledgeGitSyncSummary = {
    sourceIdentifier: config.sourceIdentifier,
    filesProcessed: 0,
    filesUnchanged: 0,
    filesFailed: 0,
    chunksCreated: 0,
    documentsDeleted: 0,
    errors: [],
  };

  try {
    logger.info('Cloning repository for KB sync', {
      requestId: config.requestId,
      repoUrl: config.repoUrl,
      branch: config.branch,
    });

    await cloneRepo(config.repoUrl, tmpDir, { branch: config.branch, depth: 1 });

    const baseDir = path.join(tmpDir, config.basePath);
    const files = collectMarkdownFiles(baseDir);
    const currentUris = new Set<string>();

    for (const filePath of files) {
      const relativePath = path.relative(tmpDir, filePath);
      const uri = buildDocumentUri(config.repoUrl, config.branch, relativePath);
      currentUris.add(uri);

      const content = fs.readFileSync(filePath, 'utf8');

      // CI's validate:kb-frontmatter (scripts/validate-kb-frontmatter.ts) enforces
      // every nlp-kb file has a frontmatter block at PR-review time, but nothing
      // enforces it at ingestion time -- a frontmatter-less file could still reach
      // the synced tree via a CI bypass or manual repo edit. ingestKnowledgeDocument()
      // itself must keep allowing frontmatter-less content (the generic
      // manageKnowledge ingest API has no such obligation), so the check belongs
      // here, at the git-sync layer that owns the "this is supposed to be an OKF
      // document" assumption.
      let hasFrontmatter: boolean;
      try {
        hasFrontmatter = extractFrontmatter(content) !== null;
      } catch {
        // Malformed YAML frontmatter (FrontmatterParseError) -- fall through to
        // ingestKnowledgeDocument, which already returns a controlled error
        // response for this, unchanged from before this check existed.
        hasFrontmatter = true;
      }

      if (!hasFrontmatter) {
        summary.filesFailed++;
        const errorMessage = 'Document has no frontmatter block — KB sync requires every synced file to carry OKF frontmatter';
        summary.errors.push({ uri, error: errorMessage });
        logger.error('Skipping KB sync file with no frontmatter block', undefined, {
          requestId: config.requestId,
          uri,
        });
        continue;
      }

      const result = await ingestKnowledgeDocument(
        { content, uri, metadata: { sourceIdentifier: config.sourceIdentifier } },
        logger,
        config.requestId
      );

      if (result.success) {
        summary.filesProcessed++;
        if ((result as { unchanged?: boolean }).unchanged === true) summary.filesUnchanged++;
        summary.chunksCreated += (result as { chunksCreated?: number }).chunksCreated || 0;
      } else {
        summary.filesFailed++;
        const errorMessage = extractErrorMessage(result as { error?: { message?: string } | string });
        summary.errors.push({ uri, error: errorMessage });
        logger.error('Failed to ingest document during KB sync', undefined, {
          requestId: config.requestId,
          uri,
          error: errorMessage,
        });
      }
    }

    const existing = await listKnowledgeBaseDocuments({ sourceIdentifier: config.sourceIdentifier });
    for (const doc of existing.documents) {
      if (!currentUris.has(doc.uri)) {
        await deleteChunksByUri(doc.uri, logger, config.requestId);
        summary.documentsDeleted++;
        logger.info('Deleted document no longer present in source repo', {
          requestId: config.requestId,
          uri: doc.uri,
        });
      }
    }

    return summary;
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

/** The exit status of a finished sync, and the run-level error line to log when it is 1. */
export type KnowledgeGitSyncExitDecision =
  | { exitCode: 0 }
  | {
      exitCode: 1;
      error: { requestId: string; sourceIdentifier: string; filesFailed: number; firstError: string };
    };

/**
 * Exit 1 when the run ingested no file and at least one failed (OpenSpec change kb-sync-embeddings-fallback,
 * design D2; GitHub issue #329 item 8): what an unusable embedding provider or a broken plugin produces, and a
 * Job that exits 0 then shows as Complete with an empty KB. One bad document among ingested ones, a run with no
 * files, and a run whose files are all unchanged (counted in `filesProcessed`, #264) exit 0. Not `chunksCreated`:
 * unchanged files create none.
 */
export function decideKnowledgeGitSyncExit(
  summary: KnowledgeGitSyncSummary,
  requestId: string
): KnowledgeGitSyncExitDecision {
  if (summary.filesProcessed > 0 || summary.filesFailed === 0) return { exitCode: 0 };
  return {
    exitCode: 1,
    error: {
      requestId,
      sourceIdentifier: summary.sourceIdentifier,
      filesFailed: summary.filesFailed,
      firstError: summary.errors[0]?.error ?? 'Unknown ingest error',
    },
  };
}

async function main(): Promise<void> {
  const repoUrl = process.env.KNOWLEDGE_SYNC_REPO_URL;
  const branch = process.env.KNOWLEDGE_SYNC_BRANCH || 'main';
  const basePath = process.env.KNOWLEDGE_SYNC_BASE_PATH;
  const sourceIdentifier = process.env.KNOWLEDGE_SYNC_SOURCE_IDENTIFIER;
  const requestId = process.env.KNOWLEDGE_SYNC_REQUEST_ID || `kb-sync_${Date.now()}`;

  if (!repoUrl || !basePath || !sourceIdentifier) {
    throw new Error(
      'KNOWLEDGE_SYNC_REPO_URL, KNOWLEDGE_SYNC_BASE_PATH, and KNOWLEDGE_SYNC_SOURCE_IDENTIFIER are required'
    );
  }

  const logger = new ConsoleLogger('KnowledgeGitSyncWorker', LogLevel.INFO);

  const pluginManager = new PluginManager(logger);
  const pluginConfigs = PluginManager.parsePluginConfig();
  if (pluginConfigs.length === 0) {
    throw new Error('No plugins configured for KB sync worker');
  }

  // Fired as a Helm post-install/post-upgrade hook, this can race the
  // agentic-tools plugin pod still starting up on a fresh install —
  // PluginManager itself only attempts discovery once for required
  // plugins, so retry here rather than relying solely on the CronJob's
  // own (much coarser, full-process-restart) backoffLimit.
  const maxAttempts = 6;
  const retryDelayMs = 10_000;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      await pluginManager.discoverPlugins(pluginConfigs);
      break;
    } catch (error) {
      if (attempt === maxAttempts) throw error;
      logger.warn('Plugin discovery failed, retrying', {
        attempt,
        maxAttempts,
        error: error instanceof Error ? error.message : String(error),
      });
      await new Promise((resolve) => setTimeout(resolve, retryDelayMs));
    }
  }
  initializePluginRegistry(pluginManager);

  const summary = await runKnowledgeGitSync({ repoUrl, branch, basePath, sourceIdentifier, requestId }, logger);

  process.stdout.write(JSON.stringify(summary));
  process.stdout.write('\n');

  const decision = decideKnowledgeGitSyncExit(summary, requestId);
  if (decision.exitCode === 1) {
    logger.error('KB sync ingested no file: every file failed', undefined, decision.error);
    // exitCode, not process.exit(): the summary above must reach stdout before the process ends.
    process.exitCode = 1;
  }
}

if (require.main === module) {
  main().catch((error) => {
    process.stderr.write(`${error instanceof Error ? error.stack || error.message : String(error)}\n`);
    process.exit(1);
  });
}
