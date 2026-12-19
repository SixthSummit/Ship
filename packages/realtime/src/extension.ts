import type {
  AnyModule,
  AnyOperation,
  ApplicationDiagnostic,
  ApplicationGraph,
  ExtensionJsonObject,
  KernelExtension,
} from "@sixthsummit/ship-core";
import {
  createOutboxWriter,
  defineExtension,
  InvalidModuleDefinitionError,
  InvalidOperationDefinitionError,
  isOutboxBackend,
  OperationExecutionError,
  transactionMode,
} from "@sixthsummit/ship-core";
import type { AnyChannel, ChannelGraphNode } from "./realtime.js";
import {
  checkOperationPublications,
  collectChannelOwners,
  isChannel,
  isChannelPublicationToken,
  moduleChannelsOf,
  operationPublishesOf,
  projectChannels,
  REALTIME_EXTENSION_ID,
} from "./realtime.js";
import {
  checkRealtimePublicationDispatch,
  createOutboxChannelPublisher,
  findRealtimePublicationOutbox,
  publicationDelivery,
} from "./realtime-publication.js";

export interface RealtimeModuleExtensionData<
  TChannels extends readonly AnyChannel[] = readonly AnyChannel[],
> {
  readonly channels: TChannels;
}

export interface RealtimeOperationExtensionData<
  TChannels extends readonly AnyChannel[] = readonly AnyChannel[],
> {
  readonly publishes: TChannels;
}

/**
 * Returns the `extensions` fragment declaring the realtime channels owned by a
 * module while preserving the literal channel tuple for type projection.
 */
export function moduleChannels<const TChannels extends readonly AnyChannel[]>(
  channels: TChannels,
): Readonly<Record<typeof REALTIME_EXTENSION_ID, RealtimeModuleExtensionData<TChannels>>> {
  if (!Array.isArray(channels) || !channels.every(isChannel)) {
    throw new InvalidModuleDefinitionError(
      "SHIP_MODULE_CHANNEL_INVALID",
      "channels must contain only defineChannel() results",
      { field: "channels" },
    );
  }
  const seen = new Set<string>();
  for (const channel of channels) {
    if (seen.has(channel.id)) {
      throw new InvalidModuleDefinitionError(
        "SHIP_MODULE_CHANNEL_DUPLICATE",
        `duplicate module channel ${JSON.stringify(channel.id)}`,
        { field: "channels" },
      );
    }
    seen.add(channel.id);
  }
  return Object.freeze({
    [REALTIME_EXTENSION_ID]: Object.freeze({
      channels: Object.freeze([...channels]) as unknown as TChannels,
    }),
  });
}

/**
 * Returns the `extensions` fragment declaring the realtime channels an
 * operation publishes to.
 */
export function operationPublishes<const TChannels extends readonly AnyChannel[]>(
  channels: TChannels,
): Readonly<Record<typeof REALTIME_EXTENSION_ID, RealtimeOperationExtensionData<TChannels>>> {
  if (!Array.isArray(channels) || !channels.every(isChannel)) {
    throw new InvalidOperationDefinitionError(
      "SHIP_OPERATION_PUBLISH_INVALID",
      "publishes must contain only defineChannel() results",
      { field: "publishes" },
    );
  }
  const seen = new Set<string>();
  for (const channel of channels) {
    if (seen.has(channel.id)) {
      throw new InvalidOperationDefinitionError(
        "SHIP_OPERATION_PUBLISH_DUPLICATE",
        `duplicate operation publication ${JSON.stringify(channel.id)}`,
        { field: "publishes" },
      );
    }
    seen.add(channel.id);
  }
  return Object.freeze({
    [REALTIME_EXTENSION_ID]: Object.freeze({
      publishes: Object.freeze([...channels]) as unknown as TChannels,
    }),
  });
}

export function readModuleChannels(module: AnyModule): readonly AnyChannel[] {
  return moduleChannelsOf(module);
}

export function readOperationPublishes(operation: AnyOperation): readonly AnyChannel[] {
  return operationPublishesOf(operation);
}

export function readRealtimeGraph(
  graph: Pick<ApplicationGraph, "extensions">,
): readonly ChannelGraphNode[] {
  const entry = graph.extensions?.[REALTIME_EXTENSION_ID];
  if (typeof entry !== "object" || entry === null) return [];
  const channels = Reflect.get(entry, "channels");
  return Array.isArray(channels) ? (channels as readonly ChannelGraphNode[]) : [];
}

/** Composable kernel extension implementing declared realtime channels and publication outbox delivery. */
export function realtimeExtension(): KernelExtension<
  typeof REALTIME_EXTENSION_ID,
  ReadonlyMap<string, { readonly module: AnyModule; readonly channel: AnyChannel }>,
  RealtimeModuleExtensionData,
  RealtimeOperationExtensionData
> {
  return defineExtension<
    typeof REALTIME_EXTENSION_ID,
    ReadonlyMap<string, { readonly module: AnyModule; readonly channel: AnyChannel }>,
    RealtimeModuleExtensionData,
    RealtimeOperationExtensionData
  >({
    id: REALTIME_EXTENSION_ID,
    collect: (context) => {
      const diagnostics: ApplicationDiagnostic[] = [];
      const owners = collectChannelOwners(context.appId, context.modules, diagnostics);
      for (const item of diagnostics) context.report(item);
      return owners;
    },
    validate: (context) => {
      const diagnostics: ApplicationDiagnostic[] = [];
      for (const module of context.modules) {
        for (const provider of module.providers) {
          if (Object.values(provider.dependencies).some(isChannelPublicationToken)) {
            context.report({
              code: "SHIP_PROVIDER_EFFECT_FORBIDDEN",
              message: `provider ${JSON.stringify(provider.token.id)} cannot hide a realtime publication effect dependency`,
              hint: "Inject channel.publication directly into each operation and declare it in publishes.",
              moduleId: module.id,
              providerId: provider.token.id,
              path: "providers.dependencies",
            });
          }
        }
        for (const operation of module.operations) {
          checkOperationPublications(context.appId, module, operation, context.state, diagnostics);
        }
      }
      checkRealtimePublicationDispatch(context.appId, context.modules, diagnostics);
      for (const item of diagnostics) context.report(item);
    },
    projectGraph: (context) => {
      const channels = projectChannels(context.modules);
      const modules: Record<string, ExtensionJsonObject> = {};
      for (const module of context.modules) {
        const owned = moduleChannelsOf(module);
        if (owned.length > 0) {
          modules[module.id] = { channels: owned.map((channel) => channel.id).sort() };
        }
      }
      const operations: Record<string, ExtensionJsonObject> = {};
      for (const operation of context.operationById.values()) {
        const publishes = operationPublishesOf(operation);
        if (publishes.length === 0) continue;
        operations[operation.id] = {
          publishes: publishes.map((channel) => channel.id).sort(),
          publicationDelivery: publicationDelivery(operation),
        };
      }
      if (
        channels.length === 0 &&
        Object.keys(modules).length === 0 &&
        Object.keys(operations).length === 0
      ) {
        return undefined;
      }
      return {
        ...(channels.length > 0 ? { app: { channels } as unknown as ExtensionJsonObject } : {}),
        ...(Object.keys(modules).length > 0 ? { modules } : {}),
        ...(Object.keys(operations).length > 0 ? { operations } : {}),
      };
    },
    projectContract: (context) => {
      const channels: Record<string, ExtensionJsonObject> = {};
      for (const channel of context.modules
        .flatMap((module) => moduleChannelsOf(module))
        .sort((left, right) => left.id.localeCompare(right.id))) {
        channels[channel.id] = {
          scope: channel.scope,
          payload: context.projectSchema(channel.payload, {
            channelId: channel.id,
            path: "payload",
            io: "output",
          }) as unknown as ExtensionJsonObject,
          presence: channel.presence,
        };
      }
      const operations: Record<string, ExtensionJsonObject> = {};
      for (const module of context.modules) {
        for (const operation of module.operations) {
          const publishes = operationPublishesOf(operation);
          if (publishes.length === 0) continue;
          operations[operation.id] = {
            publishes: publishes.map((channel) => channel.id).sort(),
          };
        }
      }
      if (Object.keys(channels).length === 0 && Object.keys(operations).length === 0) {
        return undefined;
      }
      return {
        ...(Object.keys(channels).length > 0 ? { app: { channels } } : {}),
        ...(Object.keys(operations).length > 0 ? { operations } : {}),
      };
    },
    bindDependency: async ({ app, operation, token, scope, resolveProvider }) => {
      if (isChannelPublicationToken(token) && transactionMode(operation) === "write") {
        const channelId = token.meta.channelId;
        const channel = operationPublishesOf(operation).find(
          (candidate) => candidate.id === channelId,
        );
        const outbox = findRealtimePublicationOutbox(app);
        if (!channel || !outbox) {
          throw new OperationExecutionError(
            "SHIP_OPERATION_PUBLICATION_OUTBOX_MISSING",
            `operation ${JSON.stringify(operation.id)} publishes to ${JSON.stringify(channelId)} without a mounted realtime publication module`,
            { operationId: operation.id, providerId: token.id },
          );
        }
        const backend = await resolveProvider(outbox.writer.id);
        if (!isOutboxBackend(backend) || backend.outboxId !== outbox.id) {
          throw new OperationExecutionError(
            "SHIP_OPERATION_OUTBOX_BACKEND_INVALID",
            `provider ${JSON.stringify(outbox.writer.id)} did not create the realtime publication outbox backend`,
            { operationId: operation.id, providerId: outbox.writer.id },
          );
        }
        if (!scope) {
          throw new OperationExecutionError(
            "SHIP_OPERATION_OUTBOX_SCOPE_MISSING",
            `publication to ${JSON.stringify(channelId)} was requested outside an active write transaction`,
            { operationId: operation.id, providerId: token.id },
          );
        }
        return createOutboxChannelPublisher(channel, createOutboxWriter(outbox, backend, scope));
      }
      return await resolveProvider(token.id);
    },
  });
}
