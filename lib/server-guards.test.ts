import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";

// Every server action and API route is a public endpoint. This reads the source
// of all of them, so a new one without a guard fails here. It proves the guard
// comes first in the code, not that the guard itself is right (see staff-access).

const ROOT = path.resolve(__dirname, "..");
const files = (dir: string): string[] =>
  readdirSync(path.join(ROOT, dir), { recursive: true, encoding: "utf8" })
    .filter((f) => /\.tsx?$/.test(f) && !/\.test\.tsx?$/.test(f))
    .map((f) => path.posix.join(dir, f.replaceAll("\\", "/")));
const parse = (file: string) => ts.createSourceFile(file, readFileSync(path.join(ROOT, file), "utf8"), ts.ScriptTarget.Latest, true);

const GUARDS = new Set(["requireAuth", "requireAdmin", "getSessionProfile", "getActiveUser", "rejectUnlessCron"]);
/** Open to anyone on purpose. */
const PUBLIC = new Set([
  "app/actions/auth.ts:login",
  "app/actions/auth.ts:logout",
  "app/actions/quotes.ts:submitQuote", // the website's quote form
  "app/actions/ai-artwork.ts:checkQuoteArtwork", // file check on the quote form
  "app/actions/ai-studio.ts:suggestStudioDesign", // 3D Studio
]);

type Fn = ts.FunctionDeclaration;
const functions = (sf: ts.SourceFile) => new Map(sf.statements.filter((s): s is Fn => ts.isFunctionDeclaration(s) && !!s.name).map((f) => [f.name!.text, f]));
const exported = (f: Fn) => !!f.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword);

/** The first guard call or await in source order; a local helper counts when it guards first itself. */
function guardsFirst(fn: Fn, local: Map<string, Fn>): boolean {
  let verdict: boolean | undefined;
  const visit = (n: ts.Node): void => {
    if (verdict !== undefined) return;
    if (ts.isCallExpression(n) && ts.isIdentifier(n.expression)) {
      const name = n.expression.text;
      const helper = local.get(name);
      if (GUARDS.has(name) || (helper && helper !== fn && guardsFirst(helper, local))) return void (verdict = true);
    }
    if (ts.isIdentifier(n) && n.text === "db") return void (verdict = false);
    ts.forEachChild(n, visit);
    if (ts.isAwaitExpression(n)) verdict ??= false;
  };
  if (fn.body) visit(fn.body);
  return verdict ?? false;
}

describe("server endpoints", () => {
  const actions = files("app").concat(files("lib"), files("components")).map(parse)
    .filter((sf) => sf.statements[0] && ts.isExpressionStatement(sf.statements[0]) && sf.statements[0].getText().includes("use server"));
  const routes = files("app/api").filter((f) => f.endsWith("/route.ts")).map(parse);

  it("check who is asking before anything else, unless listed as public", () => {
    const open = [...actions, ...routes].flatMap((sf) => {
      const local = functions(sf);
      return [...local.values()].filter((f) => exported(f) && !guardsFirst(f, local)).map((f) => `${sf.fileName}:${f.name!.text}`);
    });
    expect(open.sort()).toEqual([...PUBLIC].sort());
    expect(actions.length).toBeGreaterThan(10); // the scan found the files
    expect(routes.length).toBeGreaterThan(3);
  });

  it("export only functions this check can see", () => {
    for (const sf of [...actions, ...routes])
      for (const s of sf.statements) {
        const isExport = ts.isExportAssignment(s) || ts.isExportDeclaration(s) || (ts.canHaveModifiers(s) && ts.getModifiers(s)?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword));
        if (!isExport) continue;
        const config = ts.isVariableStatement(s) && /^export const (dynamic|maxDuration|revalidate)\b/.test(s.getText());
        const typeOnly = ts.isTypeAliasDeclaration(s) || ts.isInterfaceDeclaration(s) || (ts.isExportDeclaration(s) && s.isTypeOnly);
        expect(ts.isFunctionDeclaration(s) || config || typeOnly, `${sf.fileName}: ${s.getText().slice(0, 60)}`).toBe(true);
      }
  });

  it("order forms never read items through form.watch, whose array is mutated in place (total stuck at 0)", () => {
    for (const f of files("components/forms")) expect(readFileSync(path.join(ROOT, f), "utf8"), f).not.toMatch(/\.watch\(/);
  });
});
