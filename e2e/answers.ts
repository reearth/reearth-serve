type Schema = {
  $ref?: string; type?: string | string[]; format?: string; propertyNames?: Schema;
  properties?: Record<string, Schema>; required?: string[]; additionalProperties?: Schema | boolean;
  items?: Schema; anyOf?: Schema[]; const?: unknown; enum?: unknown[]; "x-extensible-enum"?: string[];
  minimum?: number; maximum?: number; exclusiveMinimum?: number; maxItems?: number;
};
type Reply = { $ref?: string; content?: Record<string, { schema: Schema }> };
type Document = {
  paths: Record<string, Record<string, { responses: Record<string, Reply> }>>;
  components: { schemas: Record<string, Schema>; responses: Record<string, Reply> };
};

const COMPARED = [
  "$ref", "type", "format int64", "format binary", "properties", "required", "additionalProperties", "items", "maxItems",
  "anyOf", "const", "enum", "x-extensible-enum", "minimum", "maximum", "exclusiveMinimum",
];
/** `propertyNames` may only say that keys are strings, which JSON leaves no choice about. */
const WITHOUT_EFFECT = ["description", "propertyNames"];
const KEYWORDS = new Set([...COMPARED, ...WITHOUT_EFFECT]);

/** Answers the document leaves out on purpose. */
const LEFT_OUT: [method: string, path: RegExp][] = [
  // The document itself and the page that shows it.
  ["get", /^\/api\/v1\/docs?$/],
  // The index page of an archive. The document has the form with a path.
  ["get", /^\/files\/[^/]+\/?$/],
  // The password form of a protected page, which only browsers send.
  ["post", /^\/files\/[^/]+\/_serve\/auth$/],
  // Preflights, which browsers send and read by themselves.
  ["options", /^\/files\/|^\/api\/v1\/assets\/[^/]+\/signed-urls$/],
];

function kind(value: unknown) {
  return value === null ? "null" : Array.isArray(value) ? "array" : typeof value;
}

export function answerChecker(doc: Document) {
  const schemaOf = (ref: string) => doc.components.schemas[ref.split("/").pop()!];
  const contentOf = (reply: Reply) => (reply.$ref ? doc.components.responses[reply.$ref.split("/").pop()!] : reply).content;

  /** A keyword that `mismatch` would skip must not look as if it were compared. */
  function requireKnownKeywords(schema: Schema, at: string, seen: Set<Schema>) {
    if (seen.has(schema)) return;
    seen.add(schema);
    for (const key of Object.keys(schema)) {
      const keyword = key === "format" ? `format ${schema.format}` : key;
      if (!KEYWORDS.has(keyword)) throw new Error(`${at}: the comparison does not know the schema keyword ${keyword}`);
    }
    if (schema.$ref) requireKnownKeywords(schemaOf(schema.$ref), schema.$ref, seen);
    const { items, propertyNames = {}, additionalProperties: rest, anyOf = [], properties = {} } = schema;
    const keyRule = Object.keys(propertyNames).find((key) => key !== "type");
    if (keyRule) throw new Error(`${at}: the comparison does not know the schema keyword ${keyRule} of propertyNames`);
    for (const child of [items, rest, ...anyOf]) if (typeof child === "object") requireKnownKeywords(child, at, seen);
    for (const [name, child] of Object.entries(properties)) requireKnownKeywords(child, `${at}.${name}`, seen);
  }
  const seen = new Set<Schema>();
  for (const [path, methods] of Object.entries(doc.paths)) {
    for (const [method, { responses }] of Object.entries(methods)) {
      for (const [status, reply] of Object.entries(responses)) {
        for (const { schema } of Object.values(contentOf(reply) ?? {})) requireKnownKeywords(schema, `${method} ${path} ${status}`, seen);
      }
    }
  }

  // `{path}` is the only parameter that can hold slashes.
  const routes = Object.entries(doc.paths).map(([path, methods]) => {
    const parts = path.split("/").map((part) => part === "{path}" ? ".+" : part.startsWith("{") ? "[^/]+" : part);
    return { path, methods, pattern: new RegExp("^" + parts.join("/") + "$"), params: path.split("{").length };
  }).sort((a, b) => a.params - b.params);

  function mismatch(value: unknown, schema: Schema, at: string): string | undefined {
    if (schema.$ref) {
      const issue = mismatch(value, schemaOf(schema.$ref), at);
      if (issue) return issue;
    }
    if (schema.anyOf) {
      const issues = schema.anyOf.map((choice) => mismatch(value, choice, at));
      if (issues.every(Boolean)) return issues.join(" or ");
    }
    const types = [schema.type].flat();
    if (schema.type && !types.includes(kind(value)) && !(types.includes("integer") && Number.isInteger(value))) {
      return `${at}: expected ${types.join(" or ")}, got ${kind(value)}`;
    }
    if ("const" in schema && value !== schema.const) return at + ": expected the documented constant";
    const choices: unknown[] | undefined = schema["x-extensible-enum"] ?? schema.enum;
    if (choices && !choices.includes(value)) return at + ": expected a documented value";
    if (typeof value === "number") {
      if (schema.format === "int64" && Math.abs(value) >= 2 ** 63) return at + ": outside int64";
      if (schema.minimum !== undefined && value < schema.minimum) return at + ": below minimum";
      if (schema.maximum !== undefined && value > schema.maximum) return at + ": above maximum";
      if (schema.exclusiveMinimum !== undefined && value <= schema.exclusiveMinimum) return at + ": expected more than the minimum";
    }
    if (Array.isArray(value) && schema.items) {
      if (schema.maxItems !== undefined && value.length > schema.maxItems) return at + ": too many items";
      for (const [i, item] of value.entries()) {
        const issue = mismatch(item, schema.items, `${at}[${i}]`);
        if (issue) return issue;
      }
    } else if (value && typeof value === "object") {
      for (const key of schema.required ?? []) if (!Object.hasOwn(value, key)) return at + "." + key + ": required field missing";
      for (const [key, field] of Object.entries(value)) {
        const named = schema.properties && Object.hasOwn(schema.properties, key);
        const child = named ? schema.properties![key] : schema.additionalProperties;
        // A key can hold data when the server is at fault, so only one that reads as a field name is shown.
        if (child === false || (schema.properties && child === undefined)) return `${at}.${/^[a-z]\w{0,39}$/i.test(key) ? key : "*"}: undocumented field`;
        if (typeof child === "object") {
          const issue = mismatch(field, child, named ? at + "." + key : at + ".*");
          if (issue) return issue;
        }
      }
    }
  }

  return async (method: string, path: string, status: number, contentType: string | null, copy: () => Response) => {
    const verb = method === "HEAD" ? "get" : method.toLowerCase();
    const route = routes.find((r) => r.pattern.test(path) && Object.hasOwn(r.methods, verb));
    if (!route) {
      if (LEFT_OUT.some(([left, pattern]) => left === verb && pattern.test(path))) return;
      // The document cannot name what does not exist: a method the server refuses, and the paths tests make up.
      if (status === 405 || (status === 404 && path.startsWith("/api/v1/absent/"))) return;
      return `${method} ${path} ${status}: undocumented operation`;
    }
    const at = `${method} ${route.path} ${status}`;
    const replies = route.methods[verb].responses;
    const reply = replies[status];
    if (!reply) return at + ": expected status " + Object.keys(replies).join(", ");
    const content = contentOf(reply);
    const type = contentType?.split(";")[0].trim().toLowerCase();
    if (status === 204 || status === 304) return;
    if (!content) return await copy().text() ? at + ": expected no body" : undefined;
    const media = type && (content[type] ?? content["*/*"]);
    if (!media) return at + ": expected " + Object.keys(content).join(" or ");
    const { schema } = media;
    if (method === "HEAD" || schema.format === "binary") return;

    function line(text: string, place: string) {
      let value: unknown;
      try { value = JSON.parse(text); } catch { return at + " " + place + ": expected JSON"; }
      const issue = mismatch(value, schema, place);
      return issue && at + " " + issue;
    }

    if (type === "application/x-ndjson") {
      const reader = copy().body!.getReader();
      const decoder = new TextDecoder();
      let tail = "", index = 0;
      for (;;) {
        const { done, value } = await reader.read();
        const lines = (tail + decoder.decode(value, { stream: !done })).split("\n");
        tail = lines.pop()!;
        for (const text of lines) {
          const issue = line(text, `line ${++index} $`);
          if (issue) {
            void reader.cancel().catch(() => {});
            return issue;
          }
        }
        if (done) return tail ? line(tail, `line ${index + 1} $`) ?? `${at} line ${index + 1}: expected a line break at its end` : undefined;
      }
    }
    if (type === "application/json" || type?.endsWith("+json")) return line(await copy().text(), "$");
  };
}
