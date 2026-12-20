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
  const operationName = options.empty === true ? undefined : (options.operationName ?? "list");
  if (operationName !== undefined) {
    if (typeof operationName !== "string" || !KEBAB_SEGMENT_PATTERN.test(operationName)) {
      throw new ScaffoldError(
        "operation id must use <module>.<operation> kebab-case notation (for example: billing.create-invoice)",
      );
    }
    if (options.access !== undefined) {
      resolveAccess(options.access, moduleId, "get");
    }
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
    if (typeof rawPath !== "string" || !/^\/[A-Za-z0-9._~:@!$&()*+,;=%/-]*$/u.test(rawPath)) {
      throw new ScaffoldError(
        "HTTP path must start with / and contain only URL path characters (no whitespace, quotes, backslashes, braces, query, or fragment)",
      );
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
    `  transport: http.${method}(${JSON.stringify(httpPath)}),`,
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
  const range = findPropertyArrayRange(source, arrayKey);
  if (!range) return null;

  const existingBody = source.slice(range.bodyStart, range.bodyEnd);
  if (/\/\/|\/\*|[\[\]{}()]/u.test(existingBody)) return null;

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
  const withSymbol = `${source.slice(0, range.start)}${formattedArray}${source.slice(range.end)}`;

  if (withSymbol.includes(importStatement)) return withSymbol;

  const parsedImports = collectTopImports(withSymbol);
  if (!parsedImports) return null;

  const importBlock = [...parsedImports.statements, importStatement];
  importBlock.sort(compareImportStatements);
  return `${parsedImports.prefix}${importBlock.join("\n")}${parsedImports.rest}`;
}

/**
 * Locate a top-level or object-property `arrayKey: [...]` range while skipping
 * strings and comments so brackets inside comments or literals cannot confuse it.
 *
 * @param {string} source
 * @param {string} arrayKey
 * @returns {{ start: number, bodyStart: number, bodyEnd: number, end: number } | null}
 */
function findPropertyArrayRange(source, arrayKey) {
  let index = 0;
  while (index < source.length) {
    const skipped = skipStringOrComment(source, index);
    if (skipped !== index) {
      index = skipped;
      continue;
    }
    if (
      source.startsWith(arrayKey, index) &&
      (index === 0 || !/[A-Za-z0-9_$]/u.test(source[index - 1])) &&
      (index + arrayKey.length === source.length ||
        !/[A-Za-z0-9_$]/u.test(source[index + arrayKey.length]))
    ) {
      let cursor = skipWhitespace(source, index + arrayKey.length);
      if (source[cursor] !== ":") {
        index += arrayKey.length;
        continue;
      }
      cursor = skipWhitespace(source, cursor + 1);
      if (source[cursor] !== "[") {
        index += arrayKey.length;
        continue;
      }
      const bodyStart = cursor + 1;
      let scan = bodyStart;
      let depth = 1;
      while (scan < source.length && depth > 0) {
        const nextScan = skipStringOrComment(source, scan);
        if (nextScan !== scan) {
          scan = nextScan;
          continue;
        }
        const ch = source[scan];
        if (ch === "[") depth += 1;
        else if (ch === "]") {
          depth -= 1;
          if (depth === 0) {
            return { start: index, bodyStart, bodyEnd: scan, end: scan + 1 };
          }
        }
        scan += 1;
      }
      return null;
    }
    index += 1;
  }
  return null;
}

/**
 * Collect contiguous top-of-file import statements (single- or multi-line),
 * preserving leading comments/blank lines and leaving the rest untouched.
 *
 * @param {string} source
 * @returns {{ prefix: string, statements: string[], rest: string } | null}
 */
function collectTopImports(source) {
  let cursor = 0;
  // Preserve leading whitespace and comments before the first import statement.
  while (cursor < source.length) {
    const nextWs = skipWhitespace(source, cursor);
    if (nextWs !== cursor) {
      cursor = nextWs;
      continue;
    }
    if (source.startsWith("//", cursor) || source.startsWith("/*", cursor)) {
      cursor = skipStringOrComment(source, cursor);
      continue;
    }
    break;
  }
  const prefix = source.slice(0, cursor);
  const statements = [];
  let scan = cursor;

  while (scan < source.length) {
    const afterWs = skipWhitespace(source, scan);
    if (!/^import(?:\s+|["'{*])/u.test(source.slice(afterWs))) {
      break;
    }
    const stmtStart = afterWs;
    let end = stmtStart;
    let sawFrom = false;
    let closed = false;
    while (end < source.length) {
      const ch = source[end];
      if (ch === "'" || ch === '"' || ch === "`") {
        end = skipStringOrComment(source, end);
        if (sawFrom) {
          const afterSpec = end;
          let trail = afterSpec;
          while (trail < source.length && (source[trail] === " " || source[trail] === "\t")) {
            trail += 1;
          }
          if (source[trail] === ";") {
            end = trail + 1;
            closed = true;
            break;
          }
          if (trail >= source.length || source[trail] === "\n" || source[trail] === "\r") {
            end = afterSpec;
            closed = true;
            break;
          }
        }
        continue;
      }
      if (source.startsWith("//", end) || source.startsWith("/*", end)) {
        end = skipStringOrComment(source, end);
        continue;
      }
      if (
        source.startsWith("from", end) &&
        (end === stmtStart || !/[A-Za-z0-9_$]/u.test(source[end - 1])) &&
        (end + 4 === source.length || !/[A-Za-z0-9_$]/u.test(source[end + 4]))
      ) {
        sawFrom = true;
        end += 4;
        continue;
      }
      if (ch === ";") {
        end += 1;
        closed = true;
        break;
      }
      end += 1;
    }
    if (!closed) return null;
    statements.push(source.slice(stmtStart, end));
    scan = end;
  }

  if (statements.length === 0) return null;
  return { prefix, statements, rest: source.slice(scan) };
}

/** @param {string} source @param {number} index */
function skipWhitespace(source, index) {
  let cursor = index;
  while (cursor < source.length && /\s/u.test(source[cursor])) cursor += 1;
  return cursor;
}

/** @param {string} source @param {number} index */
function skipStringOrComment(source, index) {
  const ch = source[index];
  if (ch === "/" && source[index + 1] === "/") {
    const newline = source.indexOf("\n", index + 2);
    return newline === -1 ? source.length : newline + 1;
  }
  if (ch === "/" && source[index + 1] === "*") {
    const close = source.indexOf("*/", index + 2);
    return close === -1 ? source.length : close + 2;
  }
  if (ch === "'" || ch === '"' || ch === "`") {
    let cursor = index + 1;
    while (cursor < source.length) {
      if (source[cursor] === "\\") {
        cursor += 2;
        continue;
      }
      if (source[cursor] === ch) return cursor + 1;
      cursor += 1;
    }
    return source.length;
  }
  return index;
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
