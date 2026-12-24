import { randomUUID } from 'node:crypto';
import type { Prisma } from '@prisma/client';
import { prisma } from '../infrastructure/prisma.js';

type ReportedPath = { cwd: string; name: string };

/** Start a Harness path report or append another page to it. */
export async function replaceHarnessPathReports(tx: Prisma.TransactionClient, input: {
  nodeId: string;
  harness: string;
  complete: boolean;
  projects: ReportedPath[];
  threads: ReportedPath[];
  refreshId: string;
  reportedAt: string;
  append?: boolean;
}) {
  if (!input.append) await tx.harnessPathReport.deleteMany({ where: { nodeId: input.nodeId, harness: input.harness } });
  await tx.harnessReportRefresh.upsert({
    where: { nodeId_harness: { nodeId: input.nodeId, harness: input.harness } },
    create: {
      nodeId: input.nodeId, harness: input.harness, refreshId: input.refreshId,
      complete: input.complete, reportedAt: input.reportedAt,
    },
    update: { refreshId: input.refreshId, complete: input.complete, reportedAt: input.reportedAt },
  });
  const paths = new Map<string, string>();
  for (const project of input.projects) paths.set(project.cwd, project.name);
  for (const thread of input.threads) if (!paths.has(thread.cwd)) paths.set(thread.cwd, thread.name);
  if (!paths.size) return;
  if (input.append) {
    for (const [path, name] of paths) await tx.harnessPathReport.upsert({
      where: { nodeId_harness_path: { nodeId: input.nodeId, harness: input.harness, path } },
      update: { name, refreshId: input.refreshId },
      create: { nodeId: input.nodeId, harness: input.harness, path, name, refreshId: input.refreshId },
    });
    return;
  }
  await tx.harnessPathReport.createMany({
    data: [...paths].map(([path, name]) => ({
      nodeId: input.nodeId, harness: input.harness, path, name, refreshId: input.refreshId,
    })),
  });
}

/** A failed first page starts an empty partial report; a failed continuation keeps pages already read. */
export async function markHarnessReportIncomplete(nodeId: string, harness: string, preserve = false) {
  await prisma.$transaction(tx => replaceHarnessPathReports(tx, {
    nodeId, harness, complete: false, projects: [], threads: [], append: preserve,
    refreshId: randomUUID(), reportedAt: new Date().toISOString(),
  }));
}
