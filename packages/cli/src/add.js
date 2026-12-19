import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { ScaffoldError } from "./create.js";

const KEBAB_SEGMENT_PATTERN = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/u;
const HTTP_METHODS = new Set(["get", "post", "put", "patch", "delete"]);
const TRANSACTION_MODES = new Set(["none", "read", "write"]);
const PATH_PARAM_PATTERN = /:([A-Za-z_][A-Za-z0-9_]*)/gu;
const PERMISSION_PATTERN = /^[a-z][a-z0-9._-]*(?::[a-z][a-z0-9._-]*)+$/u;

/**
 * Scaffold a new module under `src/modules/<moduleId>/` and optionally wire it
 * into `src/application.ts` with a starter operation.
 *
 * @param {{
 *   moduleId: string,
 *   cwd?: string,
 *   operationName?: string,
 *   empty?: boolean,
 *   access?: string,
 *   wire?: boolean
 * }} options
 */
export async function addModule(options) {
  const cwd = resolve(options.cwd ?? process.cwd());
  const moduleId = options.moduleId;
  if (typeof moduleId !== "string" || !KEBAB_SEGMENT_PATTERN.test(moduleId)) {
    throw new ScaffoldError(
      "module id must be lower-case kebab-case starting with a letter (for example: billing)",
    );
  }
  const moduleDirectory = join(cwd, "src", "modules", moduleId);
  if (await pathExists(moduleDirectory)) {
    throw new ScaffoldError(`module already exists: src/modules/${moduleId}`);
  }
  const moduleExport = `${toCamelCase(moduleId)}Module`;
  const files = [];

  await mkdir(moduleDirectory, { recursive: true });
  const modulePath = join(moduleDirectory, "module.ts");
  await writeFile(modulePath, renderModuleFile({ moduleId, moduleExport }));
  files.push(modulePath);

  if (options.empty === true) {
    const testPath = join(moduleDirectory, "module.test.ts");
    await writeFile(testPath, renderEmptyModuleTest({ moduleId, moduleExport }));
    files.push(testPath);
  } else {
    const operationName = options.operationName ?? "list";
    const starter = await addOperation({
      operationId: `${moduleId}.${operationName}`,
      cwd,
      ...(options.access !== undefined ? { access: options.access } : {}),
      wire: true,
    });
    files.push(...starter.files);
  }

  let wired = false;
  if (options.wire !== false) {
    const applicationPath = join(cwd, "src", "application.ts");
    if (await pathExists(applicationPath)) {
      const source = await readFile(applicationPath, "utf8");
      const updated = wireIntoContainerFile(source, {
        importStatement: `import { ${moduleExport} } from "./modules/${moduleId}/module.js";`,
        arrayKey: "modules",
        symbol: moduleExport,
      });
      if (updated !== null) {
        await writeFile(applicationPath, updated);
        wired = true;
      }
    }
  }

  return {
    moduleId,
    moduleExport,
    directory: moduleDirectory,
    files,
    wired,
  };
}

/**
 * Scaffold a new operation and colocated Vitest suite under an existing module,
 * optionally wiring it into `src/modules/<moduleId>/module.ts`.
 *
 * @param {{
 *   operationId: string,
 *   cwd?: string,
 *   method?: string,
 *   path?: string,
 *   transaction?: string,
 *   access?: string,
 *   wire?: boolean
 * }} options
 */
export async function addOperation(options) {
  const cwd = resolve(options.cwd ?? process.cwd());
  const { moduleId, operationName } = parseOperationId(options.operationId);
  const moduleDirectory = join(cwd, "src", "modules", moduleId);
  if (!(await pathExists(moduleDirectory))) {
    throw new ScaffoldError(
      `module src/modules/${moduleId} does not exist; run "ship-api add module ${moduleId}" first`,
    );
  }

  const operationFile = join(moduleDirectory, `${operationName}.operation.ts`);
  const testFile = join(moduleDirectory, `${operationName}.operation.test.ts`);
  if ((await pathExists(operationFile)) || (await pathExists(testFile))) {
    throw new ScaffoldError(`operation already exists: src/modules/${moduleId}/${operationName}`);
  }

  const method = resolveMethod(options.method, operationName);
  const httpPath = resolveHttpPath(options.path, moduleId, operationName, method);
  const transaction = resolveTransaction(options.transaction);
  const access = resolveAccess(options.access, moduleId, method);
  const operationExport = `${toCamelCase(operationName)}${toPascalCase(moduleId)}`;
  const moduleExport = `${toCamelCase(moduleId)}Module`;
  const pathParams = extractPathParams(httpPath);
  const hasBody = method === "post" || method === "put" || method === "patch";
  const successStatus = method === "post" && operationName.startsWith("create") ? 201 : 200;

  await writeFile(
    operationFile,
    renderOperationFile({
      operationId: options.operationId,
      operationExport,
      method,
      httpPath,
      pathParams,
      hasBody,
      successStatus,
      access,
      transaction,
    }),
  );

  const modulePath = join(moduleDirectory, "module.ts");
  let wired = false;
  if (options.wire !== false && (await pathExists(modulePath))) {
    const source = await readFile(modulePath, "utf8");
    const updated = wireIntoContainerFile(source, {
      importStatement: `import { ${operationExport} } from "./${operationName}.operation.js";`,
      arrayKey: "operations",
      symbol: operationExport,
    });
    if (updated !== null) {
      await writeFile(modulePath, updated);
      wired = true;
    }
  }

  await writeFile(
    testFile,
    renderOperationTestFile({
      moduleId,
      moduleExport,
      operationId: options.operationId,
      operationName,
      operationExport,
      pathParams,
      hasBody,
      successStatus,
      access,
      wired,
    }),
  );

  return {
    operationId: options.operationId,
    moduleId,
    operationExport,
    method,
    path: httpPath,
    files: [operationFile, testFile],
    wired,
  };
}

/** @param {string} operationId */
function parseOperationId(operationId) {
  if (typeof operationId !== "string") {
    throw new ScaffoldError("operation id must use <module>.<operation> kebab-case notation");
  }
  const parts = operationId.split(".");
  if (
    parts.length !== 2 ||
    !KEBAB_SEGMENT_PATTERN.test(parts[0]) ||
    !KEBAB_SEGMENT_PATTERN.test(parts[1])
  ) {
    throw new ScaffoldError(
      "operation id must use <module>.<operation> kebab-case notation (for example: billing.create-invoice)",
    );
  }
  return { moduleId: parts[0], operationName: parts[1] };
}

/** @param {string | undefined} rawMethod @param {string} operationName */
function resolveMethod(rawMethod, operationName) {
  if (rawMethod !== undefined) {
    const normalized = rawMethod.toLowerCase();
    if (!HTTP_METHODS.has(normalized)) {
      throw new ScaffoldError(
        `unsupported HTTP method ${JSON.stringify(rawMethod)}; expected get, post, put, patch, or delete`,
      );
    }
    return normalized;
  }
  if (/^(?:create|submit|send|notify)(?:-|$)/u.test(operationName)) return "post";
  if (/^(?:update|edit|patch)(?:-|$)/u.test(operationName)) return "patch";
  if (/^(?:replace|upsert|save)(?:-|$)/u.test(operationName)) return "put";
  if (/^(?:delete|remove)(?:-|$)/u.test(operationName)) return "delete";
  return "get";
}

/**
 * @param {string | undefined} rawPath
 * @param {string} moduleId
 * @param {string} operationName
 * @param {string} method
 */
function resolveHttpPath(rawPath, moduleId, operationName, method) {
  if (rawPath !== undefined) {
    if (typeof rawPath !== "string" || !rawPath.startsWith("/") || /\s/u.test(rawPath)) {
      throw new ScaffoldError("HTTP path must start with / and contain no whitespace");
    }
    return rawPath;
  }
  if (method === "get" && operationName === "list") return `/${moduleId}`;
  if (method === "get" && (operationName === "read" || operationName === "get")) {
    return `/${moduleId}/:id`;
  }
  if (method === "post" && operationName === "create") return `/${moduleId}`;
  if (
    (method === "patch" || method === "put" || method === "delete") &&
    ["update", "replace", "delete", "remove"].includes(operationName)
  ) {
    return `/${moduleId}/:id`;
  }
  return `/${moduleId}/${operationName}`;
}

/** @param {string | undefined} rawTransaction */
function resolveTransaction(rawTransaction) {
  const transaction = rawTransaction ?? "none";
  if (!TRANSACTION_MODES.has(transaction)) {
    throw new ScaffoldError(
      `unsupported transaction mode ${JSON.stringify(transaction)}; expected none, read, or write`,
    );
  }
  return transaction;
}

/** @param {string | undefined} rawAccess @param {string} moduleId @param {string} method */
function resolveAccess(rawAccess, moduleId, method) {
  if (rawAccess === undefined) {
    const slug = `${moduleId}:${method === "get" ? "read" : "write"}`;
    return { kind: "permission", slug };
  }
  if (rawAccess === "public") return { kind: "public" };
  if (rawAccess === "authenticated") return { kind: "authenticated" };
  if (rawAccess.startsWith("permission:")) {
    const slug = rawAccess.slice("permission:".length);
    if (!PERMISSION_PATTERN.test(slug)) {
      throw new ScaffoldError(
        `invalid permission slug ${JSON.stringify(slug)}; expected format <scope>:<action>`,
      );
    }
    return { kind: "permission", slug };
  }
  throw new ScaffoldError(
    `unsupported access mode ${JSON.stringify(rawAccess)}; expected public, authenticated, or permission:<scope>:<action>`,
  );
}

/** @param {string} httpPath */
function extractPathParams(httpPath) {
  const params = [];
  const seen = new Set();
  for (const match of httpPath.matchAll(PATH_PARAM_PATTERN)) {
    const name = match[1];
    if (!seen.has(name)) {
      seen.add(name);
      params.push(name);
    }
  }
  return params;
}

/** @param {{ moduleId: string, moduleExport: string }} params */
function renderModuleFile({ moduleId, moduleExport }) {
  return [
    'import { defineModule } from "@sixthsummit/ship-core";',
    "",
    `export const ${moduleExport} = defineModule({`,
    `  id: "${moduleId}",`,
    "  operations: [],",
    "  providers: [],",
    "  imports: [],",
    "  exports: [],",
    "});",
    "",
  ].join("\n");
}

/** @param {{ moduleId: string, moduleExport: string }} params */
function renderEmptyModuleTest({ moduleId, moduleExport }) {
  return [
    'import { defineApp } from "@sixthsummit/ship-core";',
    'import { describe, expect, it } from "vitest";',
    `import { ${moduleExport} } from "./module.js";`,
    "",
    `describe("${moduleId} module", () => {`,
    '  it("compiles cleanly into an application graph", () => {',
    `    const app = defineApp({ id: "${moduleId}-test", modules: [${moduleExport}] });`,
    `    expect(app.graph.modules.map((item) => item.id)).toContain("${moduleId}");`,
    "  });",
    "});",
    "",
  ].join("\n");
}

/**
 * @param {{
 *   operationId: string,
 *   operationExport: string,
 *   method: string,
 *   httpPath: string,
 *   pathParams: string[],
 *   hasBody: boolean,
 *   successStatus: number,
 *   access: { kind: "public" | "authenticated" } | { kind: "permission", slug: string },
 *   transaction: string
 * }} params
 */
function renderOperationFile({
  operationId,
  operationExport,
  method,
  httpPath,
  pathParams,
  hasBody,
  successStatus,
  access,
  transaction,
}) {
  const accessImport =
    access.kind === "public"
      ? "publicAccess"
      : access.kind === "authenticated"
        ? "authenticatedAccess"
        : "permission";
  const accessExpression =
    access.kind === "public"
      ? "publicAccess()"
      : access.kind === "authenticated"
        ? "authenticatedAccess()"
        : `permission("${access.slug}")`;

  const coreImports = [accessImport, "defineOperation"].sort();
  const lines = [
    `import { ${coreImports.join(", ")} } from "@sixthsummit/ship-core";`,
    'import { http } from "@sixthsummit/ship-hono";',
    'import { z } from "zod";',
    "",
  ];

  const inputEntries = [];
  if (pathParams.length > 0) {
    const paramFields = pathParams.map((param) => `${param}: z.string().min(1)`).join(", ");
    lines.push(`const paramsSchema = z.object({ ${paramFields} });`);
    inputEntries.push("params: paramsSchema");
  }
  if (hasBody) {
    lines.push("const bodySchema = z.object({ name: z.string().trim().min(1) });");
    inputEntries.push("body: bodySchema");
  }

  const outputFields = ["ok: z.literal(true)"];
  const returnFields = ["ok: true as const"];
  for (const param of pathParams) {
    outputFields.push(`${param}: z.string()`);
    returnFields.push(`${param}: input.params.${param}`);
  }
  if (hasBody) {
    outputFields.push("name: z.string()");
    returnFields.push("name: input.body.name");
  }
  const outputExpr = `z.object({ ${outputFields.join(", ")} })`;
  const outputDecl =
    `const outputSchema = ${outputExpr};`.length <= 100
      ? `const outputSchema = ${outputExpr};`
      : `const outputSchema = z.object({\n${outputFields.map((field) => `  ${field},`).join("\n")}\n});`;
  lines.push(outputDecl, "");

  const handlerArg = inputEntries.length > 0 ? "{ input }" : "";
  const returnLiteral = `{ ${returnFields.join(", ")} }`;
  const handlerLine =
    `  handler: async (${handlerArg}) => (${returnLiteral}),`.length <= 100
      ? `  handler: async (${handlerArg}) => (${returnLiteral}),`
      : [
          `  handler: async (${handlerArg}) => ({`,
          ...returnFields.map((field) => `    ${field},`),
          "  }),",
        ].join("\n");

  lines.push(
    `export const ${operationExport} = defineOperation({`,
    `  id: "${operationId}",`,
    `  transport: http.${method}("${httpPath}"),`,
    inputEntries.length > 0 ? `  input: { ${inputEntries.join(", ")} },` : "  input: {},",
    `  output: { ${successStatus}: outputSchema },`,
    `  successStatus: ${successStatus},`,
    "  errors: [],",
    `  access: ${accessExpression},`,
    `  transaction: "${transaction}",`,
    "  dependencies: {},",
    handlerLine,
    "});",
    "",
  );

  return lines.join("\n");
}

/**
 * @param {{
 *   moduleId: string,
 *   moduleExport: string,
 *   operationId: string,
 *   operationName: string,
 *   operationExport: string,
 *   pathParams: string[],
 *   hasBody: boolean,
 *   successStatus: number,
 *   access: { kind: "public" | "authenticated" } | { kind: "permission", slug: string },
 *   wired: boolean
 * }} params
 */
function renderOperationTestFile({
  moduleId,
  moduleExport,
  operationId,
  operationName,
  operationExport,
  pathParams,
  hasBody,
  successStatus,
  access,
  wired,
}) {
  const needsActor = access.kind !== "public";
  const coreImports = [
    "createExecutor",
    "defineApp",
    ...(wired ? [] : ["defineModule"]),
    ...(needsActor ? ["operationActor"] : []),
  ].sort();

  const lines = [
    `import { ${coreImports.join(", ")} } from "@sixthsummit/ship-core";`,
    'import { describe, expect, it } from "vitest";',
    ...(wired
      ? [`import { ${moduleExport} } from "./module.js";`]
      : [`import { ${operationExport} } from "./${operationName}.operation.js";`]),
    "",
  ];

  const inputParts = [];
  const dataParts = ["ok: true"];
  if (pathParams.length > 0) {
    const paramsValue = pathParams.map((param) => `${param}: "${param}-1"`).join(", ");
    inputParts.push(`params: { ${paramsValue} }`);
    for (const param of pathParams) dataParts.push(`${param}: "${param}-1"`);
  }
  if (hasBody) {
    inputParts.push('body: { name: "Sample" }');
    dataParts.push('name: "Sample"');
  }
  const sampleInput = inputParts.length > 0 ? `{ ${inputParts.join(", ")} }` : "{}";
  const expectedData = `{ ${dataParts.join(", ")} }`;

  if (wired) {
    lines.push(
      `const app = defineApp({ id: "${moduleId}-test", modules: [${moduleExport}] });`,
      "",
    );
  } else {
    lines.push(
      `const app = defineApp({`,
      `  id: "${moduleId}-test",`,
      "  modules: [",
      "    defineModule({",
      `      id: "${moduleId}",`,
      `      operations: [${operationExport}],`,
      "      providers: [],",
      "      imports: [],",
      "      exports: [],",
      "    }),",
      "  ],",
      "});",
      "",
    );
  }

  lines.push(`describe("${operationId}", () => {`);

  if (access.kind !== "public") {
    const unauthCall = `    const result = await createExecutor(app).run("${operationId}", ${sampleInput}, { requestId: "test-unauth" });`;
    lines.push(
      '  it("rejects unauthenticated requests", async () => {',
      ...(unauthCall.length <= 100
        ? [unauthCall]
        : [
            "    const result = await createExecutor(app).run(",
            `      "${operationId}",`,
            `      ${sampleInput},`,
            '      { requestId: "test-unauth" },',
            "    );",
          ]),
      "",
      "    expect(result).toMatchObject({",
      "      ok: false,",
      "      status: 401,",
      '      error: { code: "AUTHENTICATION_ERROR" },',
      "    });",
      "  });",
      "",
    );
  }

  if (access.kind === "permission") {
    lines.push(
      '  it("rejects actors missing the required permission", async () => {',
      "    const result = await createExecutor(app).run(",
      `      "${operationId}",`,
      `      ${sampleInput},`,
      "      {",
      '        requestId: "test-forbidden",',
      '        actor: operationActor({ id: "user-1", permissions: [] }),',
      "      },",
      "    );",
      "",
      "    expect(result).toMatchObject({",
      "      ok: false,",
      "      status: 403,",
      '      error: { code: "AUTHORIZATION_ERROR" },',
      "    });",
      "  });",
      "",
    );
  }

  const runOptions =
    access.kind === "permission"
      ? [
          "      {",
          '        requestId: "test-ok",',
          `        actor: operationActor({ id: "user-1", permissions: ["${access.slug}"] }),`,
          "      },",
        ].join("\n")
      : access.kind === "authenticated"
        ? [
            "      {",
            '        requestId: "test-ok",',
            '        actor: operationActor({ id: "user-1", permissions: [] }),',
            "      },",
          ].join("\n")
        : '      { requestId: "test-ok" },';

  const publicRunCall = `    const result = await createExecutor(app).run("${operationId}", ${sampleInput}, { requestId: "test-ok" });`;
  lines.push(
    '  it("succeeds for a valid request", async () => {',
    ...(access.kind === "public" && publicRunCall.length <= 100
      ? [publicRunCall]
      : [
          "    const result = await createExecutor(app).run(",
          `      "${operationId}",`,
          `      ${sampleInput},`,
          runOptions,
          "    );",
        ]),
    "",
    "    expect(result).toEqual({",
    "      ok: true,",
    `      status: ${successStatus},`,
    `      data: ${expectedData},`,
    '      requestId: "test-ok",',
    "    });",
    "  });",
    "});",
    "",
  );

  return lines.join("\n");
}

/**
 * Insert an import statement (keeping Biome's import ordering) and append a
 * symbol into `arrayKey: [...]`. Returns `null` if the file shape is unrecognized.
 *
 * @param {string} source
 * @param {{ importStatement: string, arrayKey: string, symbol: string }} edit
 */
function wireIntoContainerFile(source, { importStatement, arrayKey, symbol }) {
  const arrayPattern = new RegExp(`(\\b${arrayKey}:\\s*\\[)([\\s\\S]*?)(\\])`, "u");
  const match = arrayPattern.exec(source);
  if (!match) return null;

  const existingBody = match[2];
  const existingItems = existingBody
    .split(",")
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
  if (!existingItems.includes(symbol)) {
    existingItems.push(symbol);
  }
  const singleLine = `${arrayKey}: [${existingItems.join(", ")}]`;
  const formattedArray =
    singleLine.length + 2 <= 100
      ? singleLine
      : `${arrayKey}: [\n${existingItems.map((item) => `    ${item},`).join("\n")}\n  ]`;
  const withSymbol = `${source.slice(0, match.index)}${formattedArray}${source.slice(match.index + match[0].length)}`;

  if (withSymbol.includes(importStatement)) return withSymbol;

  const lines = withSymbol.split("\n");
  let lastImportIndex = -1;
  for (let index = 0; index < lines.length; index += 1) {
    if (lines[index].startsWith("import ")) lastImportIndex = index;
    else if (lastImportIndex !== -1 && lines[index].trim() !== "") break;
  }
  if (lastImportIndex === -1) return null;

  const importBlock = lines.slice(0, lastImportIndex + 1).filter((line) => line.length > 0);
  importBlock.push(importStatement);
  importBlock.sort(compareImportStatements);
  return [...importBlock, ...lines.slice(lastImportIndex + 1)].join("\n");
}

/** @param {string} left @param {string} right */
function compareImportStatements(left, right) {
  const leftSpec = extractImportSpecifier(left);
  const rightSpec = extractImportSpecifier(right);
  const leftRank = leftSpec.startsWith(".") ? 1 : 0;
  const rightRank = rightSpec.startsWith(".") ? 1 : 0;
  if (leftRank !== rightRank) return leftRank - rightRank;
  return leftSpec.localeCompare(rightSpec);
}

/** @param {string} statement */
function extractImportSpecifier(statement) {
  const match = /from\s+["']([^"']+)["']/u.exec(statement);
  return match ? match[1] : statement;
}

/** @param {string} name */
function toCamelCase(name) {
  return name.replace(/-([a-z0-9])/gu, (_match, char) => char.toUpperCase());
}

/** @param {string} name */
function toPascalCase(name) {
  const camel = toCamelCase(name);
  return `${camel[0].toUpperCase()}${camel.slice(1)}`;
}

/** @param {string} targetPath */
async function pathExists(targetPath) {
  try {
    await stat(targetPath);
    return true;
  } catch (error) {
    if (error && typeof error === "object" && Reflect.get(error, "code") === "ENOENT") {
      return false;
    }
    throw error;
  }
}
