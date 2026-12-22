import { randomUUID } from 'node:crypto';
import type { Prisma } from '@prisma/client';
import { prisma } from '../infrastructure/prisma.js';

type ReportedPath = { cwd: string; name: string };

/** Replace one Harness's path reports. An incomplete refresh keeps the marker and deletes every path. */
export async function replaceHarnessPathReports(tx: Prisma.TransactionClient, input: {
  nodeId: string;
  harness: string;
  complete: boolean;
  projects: ReportedPath[];
  threads: ReportedPath[];
  refreshId: string;
  reportedAt: string;
}) {
  await tx.harnessPathReport.deleteMany({ where: { nodeId: input.nodeId, harness: input.harness } });
  await tx.harnessReportRefresh.upsert({
    where: { nodeId_harness: { nodeId: input.nodeId, harness: input.harness } },
    create: {
      nodeId: input.nodeId, harness: input.harness, refreshId: input.refreshId,
      complete: input.complete, reportedAt: input.reportedAt,
    },
    update: { refreshId: input.refreshId, complete: input.complete, reportedAt: input.reportedAt },
  });
  if (!input.complete) return;
  const paths = new Map<string, string>();
  for (const project of input.projects) paths.set(project.cwd, project.name);
  for (const thread of input.threads) if (!paths.has(thread.cwd)) paths.set(thread.cwd, thread.name);
  if (!paths.size) return;
  await tx.harnessPathReport.createMany({
    data: [...paths].map(([path, name]) => ({
      nodeId: input.nodeId, harness: input.harness, path, name, refreshId: input.refreshId,
    })),
  });
}

/** A failed non-archived refresh is not a usable project list. */
export async function markHarnessReportIncomplete(nodeId: string, harness: string) {
  await prisma.$transaction(tx => replaceHarnessPathReports(tx, {
    nodeId, harness, complete: false, projects: [], threads: [],
    refreshId: randomUUID(), reportedAt: new Date().toISOString(),
  }));
}
