import type {
  AnyModule,
  ApplicationDiagnostic,
  ApplicationGraph,
  ExtensionJsonObject,
  KernelExtension,
} from "@sixthsummit/ship-core";
import { defineExtension, InvalidModuleDefinitionError } from "@sixthsummit/ship-core";
import type { AnyMailer, MailerGraphNode } from "./mail.js";
import {
  collectMailerOwners,
  isMailer,
  MAIL_EXTENSION_ID,
  moduleMailersOf,
  projectMailers,
} from "./mail.js";

export interface MailModuleExtensionData<
  TMailers extends readonly AnyMailer[] = readonly AnyMailer[],
> {
  readonly mailers: TMailers;
}

/** Returns the `extensions` fragment declaring the mailers owned by a module. */
export function moduleMailers<const TMailers extends readonly AnyMailer[]>(
  mailers: TMailers,
): Readonly<Record<typeof MAIL_EXTENSION_ID, MailModuleExtensionData<TMailers>>> {
  if (!Array.isArray(mailers) || !mailers.every(isMailer)) {
    throw new InvalidModuleDefinitionError(
      "SHIP_MODULE_MAILER_INVALID",
      "mailers must contain only defineMailer() results",
      { field: "mailers" },
    );
  }
  const seen = new Set<string>();
  for (const mailer of mailers) {
    if (seen.has(mailer.id)) {
      throw new InvalidModuleDefinitionError(
        "SHIP_MODULE_MAILER_DUPLICATE",
        `duplicate module mailer ${JSON.stringify(mailer.id)}`,
        { field: "mailers" },
      );
    }
    seen.add(mailer.id);
  }
  return Object.freeze({
    [MAIL_EXTENSION_ID]: Object.freeze({
      mailers: Object.freeze([...mailers]) as unknown as TMailers,
    }),
  });
}

export function readModuleMailers(module: AnyModule): readonly AnyMailer[] {
  return moduleMailersOf(module);
}

export function readMailGraph(
  graph: Pick<ApplicationGraph, "extensions">,
): readonly MailerGraphNode[] {
  const entry = graph.extensions?.[MAIL_EXTENSION_ID];
  if (typeof entry !== "object" || entry === null) return [];
  const mailers = Reflect.get(entry, "mailers");
  return Array.isArray(mailers) ? (mailers as readonly MailerGraphNode[]) : [];
}

/** Composable kernel extension implementing declared mailers and contract/graph projection. */
export function mailExtension(): KernelExtension<
  typeof MAIL_EXTENSION_ID,
  ReadonlyMap<string, { readonly module: AnyModule; readonly mailer: AnyMailer }>,
  MailModuleExtensionData,
  undefined
> {
  return defineExtension<
    typeof MAIL_EXTENSION_ID,
    ReadonlyMap<string, { readonly module: AnyModule; readonly mailer: AnyMailer }>,
    MailModuleExtensionData,
    undefined
  >({
    id: MAIL_EXTENSION_ID,
    collect: (context) => {
      const diagnostics: ApplicationDiagnostic[] = [];
      const owners = collectMailerOwners(context.appId, context.modules, diagnostics);
      for (const item of diagnostics) context.report(item);
      return owners;
    },
    projectGraph: (context) => {
      const mailers = projectMailers(context.modules);
      const modules: Record<string, ExtensionJsonObject> = {};
      for (const module of context.modules) {
        const owned = moduleMailersOf(module);
        if (owned.length > 0) {
          modules[module.id] = { mailers: owned.map((mailer) => mailer.id).sort() };
        }
      }
      if (mailers.length === 0 && Object.keys(modules).length === 0) return undefined;
      return {
        ...(mailers.length > 0 ? { app: { mailers } as unknown as ExtensionJsonObject } : {}),
        ...(Object.keys(modules).length > 0 ? { modules } : {}),
      };
    },
    projectContract: (context) => {
      const mailers: Record<string, ExtensionJsonObject> = {};
      for (const mailer of projectMailers(context.modules)) {
        mailers[mailer.id] = { messages: [...mailer.messages] };
      }
      if (Object.keys(mailers).length === 0) return undefined;
      return { app: { mailers } };
    },
  });
}
