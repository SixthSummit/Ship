import {
  createExecutor,
  defineApp,
  defineModule,
  defineOperation,
  jsonValueSchema,
  objectSchema,
  operationActor,
  optionalSchema,
  permission,
  stringSchema,
  valueProvider,
} from "@sixthsummit/ship-core";
import { jobBackendDependency, jobsExtension, startJobRuntime } from "@sixthsummit/ship-jobs";
import {
  allowlistInterceptor,
  defineMailDelivery,
  defineMailer,
  logMailProvider,
  type MailInterceptor,
  type MailLedger,
  type MailProvider,
  mailExtension,
  mailLedgerDependency,
  mailProviderDependency,
  moduleMailers,
} from "@sixthsummit/ship-mail";
import { mailLedgerConformance } from "@sixthsummit/ship-mail/conformance";
import { createInMemoryJobBackend, runJobOnce } from "@sixthsummit/ship-testing/jobs";
import { type PostgresTestDb, setupPostgresTestDb } from "@sixthsummit/ship-testing/postgres";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { createDrizzleMailLedger, shipMailSendsTable } from "./mail-ledger.js";

const accountsMailer = defineMailer({
  id: "accounts.mailer",
  from: "Accounts <accounts@example.test>",
  replyTo: "support@example.test",
  messages: {
    welcome: {
      payload: z.object({ name: z.string().min(1), url: z.string().url() }),
      description: "Sent once after sign-up.",
      sample: { name: "Ada", url: "https://example.test/verify/sample" },
      render: ({ name, url }) => ({
        subject: `Welcome, ${name}`,
        html: `<p>Welcome, ${name}. <a href="${url}">Verify</a></p>`,
        text: `Welcome, ${name}. Verify: ${url}`,
      }),
    },
  },
});

const sendBodySchema = objectSchema({
  to: stringSchema({ minLength: 3 }),
  name: stringSchema({ minLength: 1 }),
  key: stringSchema({ minLength: 1 }),
  tenantId: optionalSchema(stringSchema({ minLength: 1 })),
});

function createFixtureApplication(options: {
  readonly provider: MailProvider;
  readonly ledger: MailLedger;
  readonly interceptor?: MailInterceptor;
  readonly jobs?: ReturnType<typeof createInMemoryJobBackend>;
}) {
  const jobs = options.jobs ?? createInMemoryJobBackend();
  const delivery = defineMailDelivery({
    mailers: [accountsMailer],
    from: "Ship <ship@example.test>",
    ...(options.interceptor ? { interceptor: options.interceptor } : {}),
  });
  const sendWelcome = defineOperation({
    id: "accounts.send-welcome",
    input: { body: sendBodySchema },
    output: { 200: jsonValueSchema() },
    successStatus: 200,
    errors: [],
    access: permission("accounts:write"),
    transaction: "none",
    dependencies: { mail: delivery.dependency },
    handler: ({ input, services }) =>
      services.mail.send(accountsMailer, "welcome", {
        to: input.body.to,
        payload: { name: input.body.name, url: "https://example.test/verify/abc" },
        idempotencyKey: input.body.key,
        ...(input.body.tenantId !== undefined ? { tenantId: input.body.tenantId } : {}),
      }),
  });
  const accounts = defineModule({
    id: "accounts",
    operations: [sendWelcome],
    providers: [],
    imports: ["mail"],
    exports: [],
    extensions: moduleMailers([accountsMailer]),
  });
  const mail = defineModule({
    id: "mail",
    operations: [delivery.job],
    providers: [
      valueProvider(jobBackendDependency(), jobs),
      valueProvider(mailProviderDependency(), options.provider),
      valueProvider(mailLedgerDependency(), options.ledger),
    ],
    imports: [],
    exports: [jobBackendDependency()],
  });
  const app = defineApp({
    id: "mail-fixture",
    modules: [accounts, mail],
    extensions: [jobsExtension(), mailExtension()],
  });
  return { app, jobs, delivery };
}

const mailSends = shipMailSendsTable();
const schema = { mailSends };

let context: PostgresTestDb<typeof schema>;

beforeAll(async () => {
  context = await setupPostgresTestDb(schema);
}, 120_000);

afterAll(async () => {
  await context?.cleanup();
}, 60_000);

async function truncate() {
  await context.pool.query(`TRUNCATE TABLE "ship_mail_sends"`);
}

mailLedgerConformance(
  "drizzle",
  async () => {
    await truncate();
    return createDrizzleMailLedger({ database: context.db, table: mailSends });
  },
  { describe, it, beforeEach, afterEach, expect },
);

describe("mail delivery against PostgreSQL", () => {
  const sender = operationActor({ id: "ops", permissions: ["accounts:write"] });

  beforeEach(truncate);

  it("enqueues from an operation, delivers once and answers a replay from the ledger", async () => {
    const provider = logMailProvider();
    const ledger = createDrizzleMailLedger({ database: context.db, table: mailSends });
    const jobs = createInMemoryJobBackend();
    const { app } = createFixtureApplication({ provider, ledger, jobs });
    await startJobRuntime(app, { backend: jobs, mode: "api" });
    const executor = createExecutor(app);

    const body = { to: "ada@example.test", name: "Ada", key: "welcome:ada", tenantId: "acme" };
    const first = await executor.run("accounts.send-welcome", { body }, { actor: sender });
    const dedup = await executor.run("accounts.send-welcome", { body }, { actor: sender });
    expect(first).toMatchObject({ ok: true, data: { accepted: true, deduplicated: false } });
    expect(dedup).toMatchObject({ ok: true, data: { accepted: true, deduplicated: true } });

    await expect(jobs.drain()).resolves.toEqual({ executed: 1, completed: 1, failed: 0 });

    // A redelivered run (at-least-once) and a brand-new run with the same key both
    // settle from the ledger without a second provider call.
    const run = jobs.runs()[0];
    const replay = await runJobOnce(app, "mail.deliver", run?.input, { executor });
    expect(replay).toMatchObject({ ok: true, data: { status: "duplicate", attempt: 1 } });
    await executor.run("accounts.send-welcome", { body }, { actor: sender });
    await expect(jobs.drain()).resolves.toEqual({ executed: 1, completed: 1, failed: 0 });

    expect(provider.sent()).toHaveLength(1);
    const rows = await context.db.select().from(mailSends);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      idempotencyKey: "welcome:ada",
      mailerId: "accounts.mailer",
      message: "welcome",
      recipients: ["ada@example.test"],
      deliveredTo: ["ada@example.test"],
      intercepted: false,
      status: "sent",
      attempts: 1,
      provider: "log",
      providerMessageId: "log-1",
      tenantId: "acme",
    });
    expect(rows[0]?.sentAt).toBeInstanceOf(Date);
    await expect(ledger.list({ recipient: "ada@example.test", limit: 10 })).resolves.toHaveLength(
      1,
    );
    await expect(
      ledger.list({ tenantId: "acme", mailerId: "accounts.mailer", limit: 10 }),
    ).resolves.toHaveLength(1);
    await expect(ledger.list({ recipient: "bob@example.test", limit: 10 })).resolves.toHaveLength(
      0,
    );
  });

  it("records the redirected delivery while keeping the original recipient queryable", async () => {
    const provider = logMailProvider();
    const ledger = createDrizzleMailLedger({ database: context.db, table: mailSends });
    const { app } = createFixtureApplication({
      provider,
      ledger,
      interceptor: allowlistInterceptor({
        allow: ["@example.test"],
        redirectTo: ["inbox@example.test"],
      }),
    });
    const executor = createExecutor(app);
    const result = await runJobOnce(
      app,
      "mail.deliver",
      {
        mailerId: "accounts.mailer",
        message: "welcome",
        to: ["customer@real-customer.example"],
        payload: { name: "Ada", url: "https://example.test/verify/abc" },
        idempotencyKey: "welcome:customer",
      },
      { executor },
    );
    expect(result).toMatchObject({ ok: true, data: { status: "sent", intercepted: true } });
    expect(provider.sent()[0]?.envelope.to).toEqual(["inbox@example.test"]);
    const [row] = await ledger.list({ recipient: "customer@real-customer.example", limit: 1 });
    expect(row).toMatchObject({
      to: ["customer@real-customer.example"],
      deliveredTo: ["inbox@example.test"],
      intercepted: true,
      status: "sent",
    });
  });

  it("serializes concurrent claims on one key so only one run reaches the provider", async () => {
    const ledger = createDrizzleMailLedger({ database: context.db, table: mailSends });
    const claim = {
      idempotencyKey: "race",
      mailerId: "accounts.mailer",
      message: "welcome",
      to: ["ada@example.test"],
      deliveredTo: ["ada@example.test"],
      intercepted: false,
      subject: "Welcome",
      provider: "log",
      now: new Date(),
      leaseMs: 60_000,
    };
    const outcomes = await Promise.all(Array.from({ length: 8 }, () => ledger.claim(claim)));
    expect(outcomes.filter((outcome) => outcome.outcome === "claimed")).toHaveLength(1);
    expect(outcomes.filter((outcome) => outcome.outcome === "in-flight")).toHaveLength(7);
  });
});
