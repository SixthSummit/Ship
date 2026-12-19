import { defineApp, defineModule } from "@sixthsummit/ship-core";
import { defineMailer, mailExtension, moduleMailers } from "@sixthsummit/ship-mail";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { fingerprintClientContract, projectClientContract } from "./project.js";

function application(withMailer: boolean) {
  const mailer = defineMailer({
    id: "accounts.mailer",
    from: "accounts@example.test",
    messages: {
      welcome: {
        payload: z.object({ name: z.string() }),
        render: ({ name }) => ({ subject: `Hi ${name}`, html: "<p>hi</p>", text: "hi" }),
      },
      passwordReset: {
        payload: z.object({ url: z.string() }),
        render: ({ url }) => ({ subject: "Reset", html: `<a href="${url}">r</a>`, text: url }),
      },
    },
  });
  return defineApp({
    id: "mail-contract",
    modules: [
      defineModule({
        id: "accounts",
        operations: [],
        providers: [],
        imports: [],
        exports: [],
        ...(withMailer ? { extensions: moduleMailers([mailer]) } : {}),
      }),
    ],
    extensions: [mailExtension()],
  });
}

describe("projectClientContract mailers", () => {
  it("projects mailer ids and message names only", () => {
    const contract = projectClientContract(application(true));
    expect(contract.mailers).toEqual({
      "accounts.mailer": { messages: ["passwordReset", "welcome"] },
    });
    const serialized = JSON.stringify(contract);
    expect(serialized).not.toContain("accounts@example.test");
    expect(serialized).not.toContain("render");
    expect(serialized).not.toContain("<p>hi</p>");
    expect(Object.isFrozen(contract.mailers)).toBe(true);
  });

  it("omits the field when no mailer is declared, so the digest differs only when one is", () => {
    const without = projectClientContract(application(false));
    expect(without.mailers).toBeUndefined();
    expect(fingerprintClientContract(without)).not.toBe(
      fingerprintClientContract(projectClientContract(application(true))),
    );
  });
});
