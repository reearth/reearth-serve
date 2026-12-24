const TOKEN = /'(?:[^']|'')*'|"(?:[^"]|"")*"|`(?:[^`]|``)*`|\[[^\]]*\]|--[^\n]*|\/\*[\s\S]*?\*\/|[^;'"`[\-/]+|[\s\S]/g;

/** Splits a migration file, because a Hrana request carries one statement at a time. */
export function splitStatements(sql: string): string[] {
  const statements: string[] = [];
  let text = "";
  let code = "";
  const finish = () => {
    if (code.trim()) statements.push(text.trim());
    text = code = "";
  };
  for (const [token] of sql.matchAll(TOKEN)) {
    if (token === ";" && !insideTrigger(code)) {
      finish();
      continue;
    }
    text += token;
    code += token.startsWith("--") || token.startsWith("/*") ? " " : token;
  }
  finish();
  return statements;
}

function insideTrigger(code: string): boolean {
  return /^\s*CREATE\s+(?:TEMP\s+|TEMPORARY\s+)?TRIGGER\b/i.test(code) && !/;\s*END\s*$/i.test(code);
}
