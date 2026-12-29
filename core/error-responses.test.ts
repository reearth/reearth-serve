import { findTargetHandler } from "hono/utils/handler";
import ts from "typescript";
import { expect, test } from "vitest";
import { createApp } from "./app";
import { docOnlyDeps } from "./openapi.testing";

test("API handlers use the shared problem responses for errors", () => {
  const violations: string[] = [];
  const routes = createApp(docOnlyDeps()).routes.filter(({ path }) => path.startsWith("/api/v1/"));
  expect(routes.length).toBeGreaterThan(0);

  for (const { method, path, handler } of routes) {
    const source = findTargetHandler(handler).toString();
    const file = ts.createSourceFile(path, `(${source})`, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
    const diagnostics: readonly ts.Diagnostic[] = Reflect.get(file, "parseDiagnostics");
    expect(diagnostics.map((d) => d.messageText), `Cannot parse ${method} ${path}`).toEqual([]);
    function visit(node: ts.Node) {
      ts.forEachChild(node, visit);
      if (!ts.isCallExpression(node) && !ts.isNewExpression(node)) return;
      const callee = node.expression;
      const name = ts.isElementAccessExpression(callee) && ts.isStringLiteralLike(callee.argumentExpression)
        ? callee.argumentExpression.text : callee.getText().split(".").pop();
      if (!name || !["json", "body", "text", "html", "newResponse", "Response", "status"].includes(name)) return;
      const arg = node.arguments?.[name === "status" ? 0 : 1];
      if (!arg) return;
      let status = arg;
      if (ts.isObjectLiteralExpression(arg)) {
        const prop = arg.properties.find(({ name }) =>
          name && (ts.isIdentifier(name) || ts.isStringLiteralLike(name)) && name.text === "status");
        if (!prop && !arg.properties.some(ts.isSpreadAssignment)) return;
        if (prop && ts.isPropertyAssignment(prop)) status = prop.initializer;
      }
      if (!ts.isNumericLiteral(status) || Number(status.text) >= 400) {
        violations.push(`${method} ${path}: ${node.getText()}`);
      }
    }
    visit(file);
  }
  expect(violations).toEqual([]);
});
