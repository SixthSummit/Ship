import type { CredentialStore } from "@sixthsummit/ship-auth-credentials";
import { createDrizzleCredentialStore } from "@sixthsummit/ship-auth-credentials/drizzle";
import { cacheInvalidationOutbox } from "@sixthsummit/ship-cache";
import {
  createShipPostgresStack,
  createTenantRepository,
  type DrizzleTransaction,
  type TenantRepositoryFactory,
  tenantPredicate,
} from "@sixthsummit/ship-drizzle";
import { defineRealtimePublicationOutbox } from "@sixthsummit/ship-realtime";
import type { RichTextDocument } from "@sixthsummit/ship-rich-text";
import { defineStoragePurgeOutbox } from "@sixthsummit/ship-storage";
// This file is the consumer-owned data-access boundary; raw operators do not escape it.
// eslint-disable-next-line @typescript-eslint/no-restricted-imports
import { and, asc, desc, eq, gte, inArray, sql } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import { publishedChannels } from "./channels.js";
import { paymentsOutbox, reportsOutbox } from "./outbox.js";
import {
  authTables,
  documents,
  idempotencyKeys,
  jobControl,
  jobRuns,
  jobState,
  mailSendsTable,
  type portfolioSchema,
  projects,
  reportRequests,
  reportsOutboxTable,
  storageIntents,
  storageObjects,
  storagePurges,
  webhookEventsTable,
  workItems,
} from "./schema.js";

export const workItemStates = ["open", "blocked", "done"] as const;
export type WorkItemState = (typeof workItemStates)[number];

export interface PortfolioSummaryQuery {
  readonly states: readonly WorkItemState[];
  readonly minimumEffort: number;
  readonly limit: number;
}

export interface PortfolioSummaryRow {
  readonly projectId: string;
  readonly projectName: string;
  readonly itemCount: number;
  readonly totalEffort: number;
  readonly latestActivity: Date;
}

export interface ReportRequest {
  readonly recipient: string;
  readonly subject: string;
  readonly requestedBy: string;
}

export interface DocumentRow {
  readonly id: string;
  readonly title: string;
  readonly body: RichTextDocument;
  readonly bodyText: string;
}

export interface DocumentUpsert {
  readonly id: string;
  readonly title: string;
  readonly body: RichTextDocument;
  readonly bodyText: string;
}

export interface PortfolioRepository {
  summarize(query: PortfolioSummaryQuery): Promise<readonly PortfolioSummaryRow[]>;
  recordReportRequest(request: ReportRequest): Promise<{ readonly id: string }>;
  upsertDocument(document: DocumentUpsert): Promise<void>;
  readDocument(documentId: string): Promise<DocumentRow | undefined>;
  deleteDocument(documentId: string): Promise<boolean>;
}

export interface PortfolioCapabilities {
  readonly portfolio: TenantRepositoryFactory<string, PortfolioRepository>;
}

/**
 * Wires the entire PostgreSQL adapter surface (unit of work, five shared-table
 * outboxes, idempotency, webhook events, jobs + advisory locks, attachment
 * ledger, and mail ledger) through one `createShipPostgresStack` preset.
 */
export function createCustomizedPostgresStack(
  database: NodePgDatabase<typeof portfolioSchema>,
  options: { readonly jobPollIntervalMs?: number; readonly clock?: () => Date } = {},
) {
  return createShipPostgresStack({
    database,
    ...(options.clock ? { clock: options.clock } : {}),
    unitOfWork: {
      id: "database.portfolio",
      create: (transaction) => ({ portfolio: createPortfolioRepository(transaction) }),
    },
    outbox: {
      table: reportsOutboxTable,
      outboxes: {
        reports: reportsOutbox,
        cache: cacheInvalidationOutbox,
        realtime: defineRealtimePublicationOutbox(publishedChannels),
        payments: paymentsOutbox,
        storagePurge: defineStoragePurgeOutbox(),
      },
    },
    idempotency: { table: idempotencyKeys },
    webhooks: { table: webhookEventsTable },
    jobs: {
      table: jobRuns,
      stateTable: jobState,
      controlTable: jobControl,
      ...(options.jobPollIntervalMs !== undefined
        ? { pollIntervalMs: options.jobPollIntervalMs }
        : {}),
    },
    storage: {
      intents: storageIntents,
      objects: storageObjects,
      purges: storagePurges,
    },
    mail: { table: mailSendsTable },
  });
}

/** The credential store over the seven package-owned auth tables. */
export function createCredentialStore(
  database: NodePgDatabase<typeof portfolioSchema>,
): CredentialStore {
  return createDrizzleCredentialStore({ database, tables: authTables });
}

function createPortfolioRepository(
  transaction: DrizzleTransaction<typeof portfolioSchema>,
): TenantRepositoryFactory<string, PortfolioRepository> {
  return createTenantRepository({
    id: "portfolio.projects",
    transaction,
    createScoped: ({ transaction: scopedTransaction, scope }) => {
      const itemCount = sql<number>`count(${workItems.id})::int`;
      const totalEffort = sql<number>`sum(${workItems.effort})::int`;
      const latestActivity = sql<Date>`max(${workItems.createdAt})`.mapWith(workItems.createdAt);
      return Object.freeze({
        summarize: async (query: PortfolioSummaryQuery) =>
          scopedTransaction
            .select({
              projectId: projects.id,
              projectName: projects.name,
              itemCount,
              totalEffort,
              latestActivity,
            })
            .from(projects)
            .innerJoin(workItems, eq(workItems.projectId, projects.id))
            .where(
              and(
                tenantPredicate(projects.tenantId, scope),
                inArray(workItems.state, [...query.states]),
                gte(workItems.effort, query.minimumEffort),
              ),
            )
            .groupBy(projects.id, projects.name)
            .orderBy(desc(totalEffort), asc(projects.name))
            .limit(query.limit),
        recordReportRequest: async (request: ReportRequest) => {
          const [row] = await scopedTransaction
            .insert(reportRequests)
            .values({ ...request, tenantId: scope.tenantId })
            .returning({ id: reportRequests.id });
          if (!row) throw new Error("report request insert returned no row");
          return { id: row.id };
        },
        upsertDocument: async (document: DocumentUpsert) => {
          await scopedTransaction
            .insert(documents)
            .values({ ...document, tenantId: scope.tenantId })
            .onConflictDoUpdate({
              target: documents.id,
              set: {
                title: document.title,
                body: document.body,
                bodyText: document.bodyText,
                updatedAt: sql`now()`,
              },
              // The conflict target is the primary key; the tenant predicate keeps
              // a colliding id from another tenant from being overwritten.
              setWhere: tenantPredicate(documents.tenantId, scope),
            });
        },
        readDocument: async (documentId: string) => {
          const [row] = await scopedTransaction
            .select({
              id: documents.id,
              title: documents.title,
              body: documents.body,
              bodyText: documents.bodyText,
            })
            .from(documents)
            .where(and(eq(documents.id, documentId), tenantPredicate(documents.tenantId, scope)))
            .limit(1);
          return row ? { ...row, body: row.body as RichTextDocument } : undefined;
        },
        deleteDocument: async (documentId: string) => {
          const deleted = await scopedTransaction
            .delete(documents)
            .where(and(eq(documents.id, documentId), tenantPredicate(documents.tenantId, scope)))
            .returning({ id: documents.id });
          return deleted.length > 0;
        },
      });
    },
  });
}
