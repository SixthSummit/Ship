import {
  defineApp,
  defineModule,
  defineOperation,
  operationError,
  publicAccess,
} from "@sixthsummit/ship-core";
import { http } from "@sixthsummit/ship-hono";
import { z } from "zod";

const base = { errors: [], access: publicAccess(), transaction: "none", dependencies: {} } as const;
const missing = operationError({
  code: "ACCOUNT_NOT_FOUND",
  status: 404,
  message: "Account not found",
  details: z.object({ accountId: z.string(), extension: z.string() }),
});
const get = defineOperation({
  ...base,
  id: "accounts.get",
  transport: http.get("/accounts/:accountId"),
  input: { params: z.object({ accountId: z.string() }) },
  output: { 200: z.object({ id: z.string() }) },
  successStatus: 200,
  errors: [missing],
  handler: ({ input }) => ({ id: input.params.accountId }),
});
const create = defineOperation({
  ...base,
  id: "accounts.create",
  transport: http.post("/accounts"),
  input: {
    body: z.object({
      name: z.string().min(1),
      tenantId: z.string().min(1),
      note: z.string().nullable().optional(),
      enabled: z.boolean().optional(),
    }),
  },
  output: { 201: z.object({ id: z.string(), name: z.number() }) },
  successStatus: 201,
  handler: () => ({ id: "created", name: 1 }),
});
export const app = defineApp({
  id: "joint-conformance",
  modules: [
    defineModule({
      id: "accounts",
      operations: [get, create],
      providers: [],
      imports: [],
      exports: [],
    }),
  ],
});
