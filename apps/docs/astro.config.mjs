import starlight from "@astrojs/starlight";
import { defineConfig } from "astro/config";

// https://astro.build/config
export default defineConfig({
  site: "https://docs.shipapi.dev",
  integrations: [
    starlight({
      title: "ShipAPI",
      description:
        "A TypeScript operation kernel with compiled contracts, explicit capabilities, and independently selectable adapters.",
      social: [{ icon: "github", label: "GitHub", href: "https://github.com/SixthSummit/Ship" }],
      // editLink targets the SOURCE markdown in /docs/ (or docs/v4/) on GitHub,
      // not the projected copy in apps/docs/src/content/docs/. Critical: edits
      // made via the GitHub link land on the source-of-truth file.
      editLink: {
        baseUrl: "https://github.com/SixthSummit/Ship/edit/dev/docs/",
      },
      lastUpdated: true,
      customCss: ["./src/styles/custom.css"],
      head: [
        {
          tag: "meta",
          attrs: { name: "theme-color", content: "#0ea5e9" },
        },
      ],
      // Sidebar IA. Each entry maps to a file the `scripts/copy-docs.mjs`
      // mirror projects from /docs/, /docs/v4/, AGENTS.md, or the v4
      // reference template README. Adding a new section here without a
      // matching ALLOW_LIST entry produces a 404 — keep them in sync.
      sidebar: [
        {
          label: "Getting Started",
          items: [
            { label: "Quick Start", slug: "getting-started/quick-start" },
            { label: "Operation template", slug: "getting-started/operation-template" },
            { label: "Project structure", slug: "getting-started/project-structure" },
            { label: "Agent onboarding", slug: "getting-started/agents" },
          ],
        },
        {
          label: "Operation Kernel",
          items: [
            { label: "Operations, HTTP & validation", slug: "concepts/routes-and-validation" },
            { label: "Typed client", slug: "cross-framework/typed-client" },
            { label: "Public API surface", slug: "public-api-surface" },
            { label: "Versioning", slug: "versioning" },
          ],
        },
        {
          label: "Kernel Capabilities",
          items: [
            { label: "Realtime publication", slug: "kernel/realtime" },
            { label: "Streaming responses", slug: "kernel/streaming" },
            { label: "Managed storage", slug: "features/storage" },
            { label: "Transactional mail", slug: "features/mail" },
            { label: "Operator console", slug: "features/console" },
            { label: "Credential auth", slug: "features/auth-credentials" },
            { label: "Rich text fields", slug: "features/rich-text" },
            { label: "Schema safety", slug: "features/schema-safety" },
            { label: "Observability", slug: "features/observability" },
          ],
        },
        {
          label: "Cross-Framework",
          items: [
            { label: "ShipAngular consumption", slug: "cross-framework/shipangular" },
            { label: "React Native + Expo", slug: "cross-framework/react-native-expo" },
          ],
        },
        {
          label: "Tooling",
          items: [
            { label: "CLI reference", slug: "tooling/cli" },
            { label: "MCP & agent tooling", slug: "tooling/agent-tooling" },
          ],
        },
        {
          label: "Reference",
          items: [
            { label: "Launch announcement", slug: "v4-launch" },
            { label: "Implementation status", slug: "v4-status" },
          ],
        },
      ],
    }),
  ],
});
