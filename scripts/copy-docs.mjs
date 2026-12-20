#!/usr/bin/env node
/**
 * copy-docs.mjs
 *
 * Mirrors a curated v4-only slice of the repo's markdown into
 * apps/docs/src/content/docs/ for the Starlight site. Runs as
 * predev / prebuild from apps/docs/.
 *
 * Source-of-truth invariant: the site is a *projection*. Every
 * file in the allow-list below stays canonical at its source path
 * (so AGENTS.md and agents reading the docs directly stay in sync).
 *
 * Transforms applied per file:
 *  1. Inject Starlight frontmatter (title from first H1, description
 *     from first paragraph below the H1, stripped of inline markdown).
 *  2. Strip the source H1 (Starlight renders `title` as the page heading).
 *  3. Rewrite cross-doc links to either site slugs (when the link target
 *     is in the allow-list) or GitHub blob URLs on the `dev` branch
 *     (when the target lives outside the projected slice — e.g.
 *     packages/).
 *
 * Adapted from ShipAngular's scripts/copy-docs.mjs — same shape,
 * v4-only allow-list, ship-api repo URLs.
 */
import { mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { dirname, posix, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(__dirname, "..");
const targetRoot = resolve(repoRoot, "apps/docs/src/content/docs");

const REPO_BLOB_URL = "https://github.com/SixthSummit/Ship/blob/dev";

/**
 * v4-only allow-list. Each entry is `{ src, target, title? }`:
 *   - `src`     — repo-relative POSIX path to the source markdown.
 *   - `target`  — POSIX path relative to apps/docs/src/content/docs/.
 *                 Must end in `.md`. Subdirs are created as needed.
 *   - `title?`  — overrides the first-H1 title for the projection.
 *                 Use when the source H1 is a Mustache placeholder
 *                 (templates), or when the source title is too
 *                 long / context-loaded for a Starlight sidebar entry.
 *
 * Adding a file: append to this list (no need to touch the walker).
 * Removing a file: delete the entry; `clean()` removes the projected
 * copy on next run.
 */
const ALLOW_LIST = [
  // Reference (launch + status + public API)
  { src: "docs/V4_LAUNCH.md", target: "v4-launch.md" },
  { src: "docs/V4_STATUS.md", target: "v4-status.md" },
  { src: "docs/PUBLIC_API_SURFACE.md", target: "public-api-surface.md" },
  { src: "docs/VERSIONING.md", target: "versioning.md" },

  // Getting Started
  { src: "AGENTS.md", target: "getting-started/agents.md" },
  {
    src: "packages/cli/templates/operation/README.md",
    target: "getting-started/operation-template.md",
    title: "Operation template",
  },
  { src: "docs/v4/quick-start.md", target: "getting-started/quick-start.md" },
  { src: "docs/v4/project-structure.md", target: "getting-started/project-structure.md" },

  // Core Concepts
  { src: "docs/v4/concepts/routes-and-validation.md", target: "concepts/routes-and-validation.md" },

  // Cross-Framework
  { src: "docs/v4/cross-framework/typed-client.md", target: "cross-framework/typed-client.md" },
  { src: "docs/v4/cross-framework/shipangular.md", target: "cross-framework/shipangular.md" },
  {
    src: "docs/v4/cross-framework/react-native-expo.md",
    target: "cross-framework/react-native-expo.md",
  },

  // Tooling
  { src: "docs/v4/tooling/cli.md", target: "tooling/cli.md" },
  { src: "docs/v4/tooling/agent-tooling.md", target: "tooling/agent-tooling.md" },

  // Kernel Capabilities & Adapters
  { src: "docs/v4/features/observability.md", target: "features/observability.md" },
  { src: "docs/v4/features/storage.md", target: "features/storage.md" },
  { src: "docs/v4/features/schema-safety.md", target: "features/schema-safety.md" },
  { src: "docs/v4/features/mail.md", target: "features/mail.md" },
  { src: "docs/v4/features/auth-credentials.md", target: "features/auth-credentials.md" },
  { src: "docs/v4/features/rich-text.md", target: "features/rich-text.md" },
  { src: "docs/v4/features/console.md", target: "features/console.md" },
  { src: "docs/v4/realtime.md", target: "kernel/realtime.md", title: "Realtime publication" },
  { src: "docs/v4/streaming.md", target: "kernel/streaming.md", title: "Streaming responses" },
];

/**
 * Reverse-lookup: source repo-relative POSIX path → target site slug.
 * Used by `rewriteLinks` to turn `[label](docs/V4_STATUS.md)` into
 * `[label](/v4-status/)`. Only allow-listed files become site links;
 * anything else becomes a GitHub blob URL.
 */
const SLUG_MAP = new Map(ALLOW_LIST.map(({ src, target }) => [src, targetToSlug(target)]));

function targetToSlug(targetRelMd) {
  // "v4-launch.md" → "/v4-launch/"
  // "getting-started/agents.md" → "/getting-started/agents/"
  return "/" + targetRelMd.replace(/\.md$/i, "") + "/";
}

function parseFrontmatter(markdown) {
  const lines = markdown.split("\n");
  let title = null;
  const descriptionLines = [];
  let i = 0;
  // Find first H1.
  for (; i < lines.length; i++) {
    const m = /^#\s+(.+?)\s*$/.exec(lines[i]);
    if (m) {
      title = m[1].trim();
      i++;
      break;
    }
  }
  // Skip blanks after H1.
  while (i < lines.length && lines[i].trim() === "") i++;
  // Capture the next non-empty block as the description (until blank line).
  while (i < lines.length && lines[i].trim() !== "") {
    descriptionLines.push(lines[i].trim());
    i++;
  }
  // Drop blockquote markers BEFORE joining — V4_LAUNCH.md and V4_STATUS.md
  // open with multi-line blockquotes (audience tag + status). Each line
  // starts with `> `; we strip per-line then join.
  let description = descriptionLines
    .map((line) => line.replace(/^>\s*/, ""))
    .join(" ")
    .trim();
  // Strip basic inline markdown for the description meta tag.
  description = description
    .replace(/`([^`]+)`/g, "$1")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/\*([^*]+)\*/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/\s+/g, " ");
  if (description.length > 200) description = description.slice(0, 197) + "…";
  return { title, description };
}

function stripFirstH1(markdown) {
  const lines = markdown.split("\n");
  for (let i = 0; i < lines.length; i++) {
    if (/^#\s+.+/.test(lines[i])) {
      // Drop the H1 and any single blank line directly after it.
      lines.splice(i, 1);
      if (i < lines.length && lines[i].trim() === "") lines.splice(i, 1);
      return lines.join("\n");
    }
  }
  return markdown;
}

/**
 * Rewrite `[label](relative/or/absolute-from-repo-root/PATH.md)` and
 * `[label](./BAR.md)` into either:
 *   - A site slug (when the target is in the allow-list), or
 *   - A GitHub blob URL on `main` (when the target lives outside the
 *     projected slice — agents and human readers can still follow the
 *     link, just to the canonical source on GitHub).
 *
 * Absolute URLs (https://, mailto:), in-page anchors (#…), and root-
 * absolute paths (/foo) are left untouched.
 */
function rewriteLinks(markdown, srcRepoRel) {
  const srcAbs = resolve(repoRoot, srcRepoRel);
  return markdown.replace(/\]\(([^)]+)\)/g, (full, target) => {
    if (
      /^https?:\/\//i.test(target) ||
      target.startsWith("mailto:") ||
      target.startsWith("#") ||
      target.startsWith("/")
    ) {
      return full;
    }
    // Split off any #anchor and ?query.
    const hashIdx = target.search(/[#?]/);
    const path = hashIdx === -1 ? target : target.slice(0, hashIdx);
    const tail = hashIdx === -1 ? "" : target.slice(hashIdx);

    // Resolve relative to the source file, then make it repo-relative.
    const resolvedAbs = resolve(dirname(srcAbs), path);
    const repoRel = relative(repoRoot, resolvedAbs).split(/\\|\//).join(posix.sep);

    if (repoRel.startsWith("..")) {
      // Link escapes the repo entirely (rare; usually a typo). Leave alone.
      return full;
    }

    // Allow-listed → site slug.
    const slug = SLUG_MAP.get(repoRel);
    if (slug) return `](${slug}${tail})`;

    // Outside the projection → GitHub blob URL on main. Preserves the
    // ability to follow the link, just goes to the canonical source.
    return `](${REPO_BLOB_URL}/${repoRel}${tail})`;
  });
}

function escapeYamlString(value) {
  return value.replace(/"/g, '\\"');
}

async function processEntry({ src, target, title: titleOverride }) {
  const srcAbs = resolve(repoRoot, src);
  if (!(await exists(srcAbs))) {
    throw new Error(`copy-docs: source not found at ${src} (declared in ALLOW_LIST)`);
  }
  const targetAbs = resolve(targetRoot, target);
  const raw = await readFile(srcAbs, "utf8");
  const { title: extractedTitle, description } = parseFrontmatter(raw);
  const title = titleOverride ?? extractedTitle ?? src;
  const stripped = stripFirstH1(raw);
  const linked = rewriteLinks(stripped, src);
  const fm = ["---", `title: "${escapeYamlString(title)}"`];
  if (description) fm.push(`description: "${escapeYamlString(description)}"`);
  fm.push("---", "");
  const out = fm.join("\n") + linked.trimStart();
  await mkdir(dirname(targetAbs), { recursive: true });
  await writeFile(targetAbs, out, "utf8");
  return target;
}

async function exists(p) {
  try {
    await stat(p);
    return true;
  } catch {
    return false;
  }
}

/**
 * Remove every file/dir the allow-list owns, so a removed entry doesn't
 * leave a stale projected copy behind. Idempotent.
 */
async function clean() {
  // Every directory and root-level `.md` below targetRoot is generated. The
  // hand-authored splash page is `index.mdx` and is deliberately preserved.
  // Removing the whole generated projection also cleans targets deleted from
  // ALLOW_LIST instead of leaving stale public routes behind.
  for (const entry of await readdir(targetRoot, { withFileTypes: true })) {
    const path = resolve(targetRoot, entry.name);
    if (entry.isDirectory()) await rm(path, { recursive: true, force: true });
    else if (entry.isFile() && entry.name.endsWith(".md")) await rm(path, { force: true });
  }
}

async function main() {
  await mkdir(targetRoot, { recursive: true });
  await clean();
  const written = [];
  for (const entry of ALLOW_LIST) {
    written.push(await processEntry(entry));
  }
  written.sort();
  console.log(`copy-docs: synced ${written.length} files into ${relative(repoRoot, targetRoot)}/`);
  for (const rel of written) console.log(`  - ${rel}`);
}

main().catch((err) => {
  console.error("copy-docs failed:", err);
  process.exit(1);
});
