import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { addModule, addOperation } from "./add.js";
import { createOperationProject } from "./create.js";

const sourceDirectory = dirname(fileURLToPath(import.meta.url));
const templateDirectory = resolve(sourceDirectory, "../templates/operation");
const releaseManifest = {
  schemaVersion: 1,
  packageManager: "pnpm@10.34.6",
  packages: {
    "@sixthsummit/ship-contract": "1.6.0",
    "@sixthsummit/ship-core": "1.3.0",
    "@sixthsummit/ship-hono": "1.3.0",
  },
  dependencies: { hono: "^4.13.13", zod: "^4.6.7" },
  devDependencies: { "@sixthsummit/ship-cli": "1.4.0" },
};

describe("incremental paved-road scaffolding", () => {
  let projectDirectory;
  let temporaryDirectory;

  beforeEach(async () => {
    temporaryDirectory = await mkdtemp(resolve(tmpdir(), "ship-cli-add-test-"));
    const created = await createOperationProject({
      projectName: "sample-api",
      cwd: temporaryDirectory,
      skipInstall: true,
      templateDirectory,
      releaseManifest,
    });
    projectDirectory = created.targetDirectory;
  });

  afterEach(async () => {
    await rm(temporaryDirectory, { force: true, recursive: true });
  });

  it("scaffolds a module with a starter plain-Zod operation and wires src/application.ts", async () => {
    const result = await addModule({ moduleId: "billing", cwd: projectDirectory });

    expect(result).toMatchObject({
      moduleId: "billing",
      moduleExport: "billingModule",
      wired: true,
    });
    const appFile = await readFile(resolve(projectDirectory, "src/application.ts"), "utf8");
    expect(appFile).toContain('import { billingModule } from "./modules/billing/module.js";');
    expect(appFile).toContain("modules: [systemModule, billingModule],");
    expect(appFile.indexOf("./modules/billing/module.js")).toBeLessThan(
      appFile.indexOf("./modules/system/module.js"),
    );

    const opFile = await readFile(
      resolve(projectDirectory, "src/modules/billing/list.operation.ts"),
      "utf8",
    );
    expect(opFile).toContain('id: "billing.list"');
    expect(opFile).toContain('http.get("/billing")');
    expect(opFile).toContain('permission("billing:read")');
    expect(opFile).not.toContain("contractSchema");

    const testFile = await readFile(
      resolve(projectDirectory, "src/modules/billing/list.operation.test.ts"),
      "utf8",
    );
    expect(testFile).toContain("rejects unauthenticated requests");
    expect(testFile).toContain("rejects actors missing the required permission");
    expect(testFile).toContain('permissions: ["billing:read"]');
  });

  it("supports empty modules and refuses duplicates or invalid names", async () => {
    const empty = await addModule({ moduleId: "audit-log", empty: true, cwd: projectDirectory });
    expect(empty.files).toHaveLength(2);
    const testFile = await readFile(
      resolve(projectDirectory, "src/modules/audit-log/module.test.ts"),
      "utf8",
    );
    expect(testFile).toContain(
      'expect(app.graph.modules.map((item) => item.id)).toContain("audit-log")',
    );

    await expect(addModule({ moduleId: "audit-log", cwd: projectDirectory })).rejects.toThrow(
      /already exists/,
    );
    await expect(addModule({ moduleId: "BadName", cwd: projectDirectory })).rejects.toThrow(
      /lower-case kebab-case/,
    );
  });

  it("infers HTTP methods, path params, reserved-word-safe exports, and wires module.ts", async () => {
    await addModule({ moduleId: "orders", cwd: projectDirectory });
    const create = await addOperation({
      operationId: "orders.create-item",
      cwd: projectDirectory,
    });
    const remove = await addOperation({
      operationId: "orders.delete",
      cwd: projectDirectory,
      access: "authenticated",
    });
    const custom = await addOperation({
      operationId: "orders.archive",
      cwd: projectDirectory,
      method: "post",
      path: "/tenants/:tenantId/orders/:orderId/archive",
      access: "public",
      wire: false,
    });

    expect(create).toMatchObject({
      operationExport: "createItemOrders",
      method: "post",
      path: "/orders/create-item",
      wired: true,
    });
    expect(remove).toMatchObject({
      operationExport: "deleteOrders",
      method: "delete",
      path: "/orders/:id",
      wired: true,
    });
    expect(custom).toMatchObject({
      operationExport: "archiveOrders",
      method: "post",
      path: "/tenants/:tenantId/orders/:orderId/archive",
      wired: false,
    });

    const customSource = await readFile(
      resolve(projectDirectory, "src/modules/orders/archive.operation.ts"),
      "utf8",
    );
    expect(customSource).toContain("tenantId: z.string().min(1), orderId: z.string().min(1)");
    expect(customSource).toContain("publicAccess()");

    const moduleSource = await readFile(
      resolve(projectDirectory, "src/modules/orders/module.ts"),
      "utf8",
    );
    expect(moduleSource).toContain("operations: [listOrders, createItemOrders, deleteOrders],");
  });

  it("refuses missing modules, duplicate operations, and invalid options", async () => {
    await expect(
      addOperation({ operationId: "missing.list", cwd: projectDirectory }),
    ).rejects.toThrow(/ship-api add module missing/);
    await expect(
      addOperation({ operationId: "invalid-id", cwd: projectDirectory }),
    ).rejects.toThrow(/<module>\.<operation>/);
    await expect(
      addOperation({
        operationId: "system.extra",
        method: "trace",
        cwd: projectDirectory,
      }),
    ).rejects.toThrow(/unsupported HTTP method/);
    await expect(
      addOperation({
        operationId: "system.extra",
        access: "permission:bad",
        cwd: projectDirectory,
      }),
    ).rejects.toThrow(/invalid permission slug/);
    await expect(
      addOperation({ operationId: "system.health", cwd: projectDirectory }),
    ).rejects.toThrow(/already exists/);
  });
});
