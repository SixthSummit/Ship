import type { KernelExtension } from "@sixthsummit/ship-core";
import { defineExtension } from "@sixthsummit/ship-core";
import { describeWebhookOperation, WEBHOOKS_EXTENSION_ID } from "./webhook.js";

const CACHE_EXTENSION_ID = "ship.cache";

/**
 * Composable kernel extension for declared inbound webhooks: rejects read
 * caching attached to webhook receive/replay operations and excludes receive
 * webhooks from the client contract unless `includeWebhooks: true`.
 */
export function webhooksExtension(): KernelExtension<typeof WEBHOOKS_EXTENSION_ID> {
  return defineExtension<typeof WEBHOOKS_EXTENSION_ID>({
    id: WEBHOOKS_EXTENSION_ID,
    validate: (context) => {
      for (const module of context.modules) {
        for (const operation of module.operations) {
          const role = describeWebhookOperation(operation);
          if (!role || (role.role !== "receive" && role.role !== "replay")) continue;
          const cacheExt = operation.extensions?.[CACHE_EXTENSION_ID];
          if (
            typeof cacheExt === "object" &&
            cacheExt !== null &&
            Reflect.get(cacheExt, "cache") !== undefined
          ) {
            context.report({
              code: "SHIP_WEBHOOK_CACHE_FORBIDDEN",
              message: `webhook ${JSON.stringify(operation.id)} declares a read cache; webhook acknowledgements and replays are never cached`,
              hint: "Remove cacheOperation() / withCache() from the webhook operation.",
              moduleId: module.id,
              operationId: operation.id,
              path: "cache",
            });
          }
        }
      }
    },
    projectContract: (context) => {
      if (context.options.includeWebhooks === true) return undefined;
      const excludeOperations: string[] = [];
      for (const module of context.modules) {
        for (const operation of module.operations) {
          if (describeWebhookOperation(operation)?.role === "receive") {
            excludeOperations.push(operation.id);
          }
        }
      }
      if (excludeOperations.length === 0) return undefined;
      return { excludeOperations: excludeOperations.sort() };
    },
  });
}
