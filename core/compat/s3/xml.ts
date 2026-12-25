/**
 * The XML of the S3 API. Request bodies are lists of flat records, so the
 * parser reads elements and text and refuses the rest of XML: a DTD, a
 * comment, CDATA, a processing instruction, and any entity but the five
 * predefined ones and character references.
 */

export type XmlElement = { name: string; text: string; children: XmlElement[] };

const MAX_DEPTH = 4;
const S3_NAMESPACE = "http://s3.amazonaws.com/doc/2006-03-01/";
const NAME = "[A-Za-z_][A-Za-z0-9_.-]*";
const OPEN_TAG = new RegExp(`<(${NAME})(\\s+xmlns="([^"<&]*)")?\\s*(/?)>`, "y");
const CLOSE_TAG = new RegExp(`</(${NAME})\\s*>`, "y");
const DECLARATION = /^\uFEFF?<\?xml\s+version=(?:"1\.0"|'1\.0')(?:\s+encoding=(?:"[Uu][Tt][Ff]-8"|'[Uu][Tt][Ff]-8'))?(?:\s+standalone=(?:"(?:yes|no)"|'(?:yes|no)'))?\s*\?>/;

/** The characters XML 1.0 allows. */
const FORBIDDEN_CHARACTER = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]/;

const PREDEFINED: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };

function characterOf(reference: string): string | null {
  const code = reference[1] === "x" ? parseInt(reference.slice(2), 16) : parseInt(reference.slice(1), 10);
  if (code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff) || code === 0) return null;
  const character = String.fromCodePoint(code);
  return character === "\ufffe" || character === "\uffff" ? null : character;
}

function unescape(raw: string): string | null {
  if (/&(?![^;&]{1,10};)/.test(raw)) return null;
  let valid = !raw.includes("]]>");
  const text = raw.replace(/\r\n?/g, "\n").replace(/&([^;&]{1,10};)?/g, (_, body: string | undefined) => {
    const reference = body?.slice(0, -1) ?? "";
    const character = Object.hasOwn(PREDEFINED, reference) ? PREDEFINED[reference]
      : /^#(?:\d{1,7}|x[0-9A-Fa-f]{1,6})$/.test(reference) ? characterOf(reference) : null;
    if (character === null) valid = false;
    return character ?? "";
  });
  return valid ? text : null;
}

/**
 * The root element, or null when the text is anything else than one element
 * tree of at most `maxElements` elements.
 */
export function parseXml(bytes: Uint8Array, maxElements: number): XmlElement | null {
  let source: string;
  try {
    source = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return null;
  }
  if (FORBIDDEN_CHARACTER.test(source)) return null;
  let at = DECLARATION.exec(source)?.[0].length ?? (source.startsWith("\uFEFF") ? 1 : 0);
  let elements = 0;
  let root: XmlElement | null = null;
  const open: XmlElement[] = [];
  while (at < source.length) {
    const tag = source.indexOf("<", at);
    const raw = source.slice(at, tag === -1 ? undefined : tag);
    const parent = open[open.length - 1];
    if (parent) {
      const text = unescape(raw);
      if (text === null) return null;
      parent.text += text;
    } else if (raw.trim() !== "") {
      return null;
    }
    if (tag === -1) break;
    CLOSE_TAG.lastIndex = tag;
    const closing = CLOSE_TAG.exec(source);
    if (closing) {
      const closed = open.pop();
      if (closed?.name !== closing[1] || (closed.children.length > 0 && closed.text.trim() !== "")) return null;
      at = CLOSE_TAG.lastIndex;
      continue;
    }
    OPEN_TAG.lastIndex = tag;
    const opening = OPEN_TAG.exec(source);
    if (!opening || ++elements > maxElements) return null;
    const [, name, , namespace, empty] = opening;
    if (namespace !== undefined && namespace !== S3_NAMESPACE) return null;
    const node: XmlElement = { name, text: "", children: [] };
    if (parent) parent.children.push(node);
    else if (root) return null;
    else root = node;
    if (!empty) {
      if (open.length === MAX_DEPTH) return null;
      open.push(node);
    }
    at = OPEN_TAG.lastIndex;
  }
  return open.length === 0 ? root : null;
}

/** The children by name, or null when one is not in `allowed`, repeats, or holds elements. */
export function recordOf<Name extends string>(node: XmlElement, allowed: readonly Name[]): Partial<Record<Name, string>> | null {
  const record: Partial<Record<Name, string>> = {};
  for (const { name, text, children } of node.children) {
    const known = allowed.find((n) => n === name);
    if (!known || record[known] !== undefined || children.length > 0) return null;
    record[known] = text;
  }
  return record;
}

/** Control characters go out as references, as S3 sends them, so a key that holds one does not end the listing. */
function escape(text: string): string {
  return text.replace(/[<>&'"\u0000-\u001f\u007f\ufffe\uffff]/g, (ch) => `&#${ch.charCodeAt(0)};`);
}

export function element(name: string, text: string | number | boolean): string {
  return `<${name}>${escape(String(text))}</${name}>`;
}

export function xmlDocument(body: string): string {
  return `<?xml version="1.0" encoding="UTF-8"?>\n${body}`;
}

export function s3Document(root: string, body: string): string {
  return xmlDocument(`<${root} xmlns="${S3_NAMESPACE}">${body}</${root}>`);
}

if (import.meta.vitest) {
  const { test, expect } = import.meta.vitest;
  const parse = (text: string, max = 100) => parseXml(new TextEncoder().encode(text), max);
  const leaf = (name: string, text: string): XmlElement => ({ name, text, children: [] });

  test("reads nested elements, the declaration, the S3 namespace, empty elements and references", () => {
    const tree = parse(
      '<?xml version="1.0" encoding="UTF-8"?>\n<Delete xmlns="http://s3.amazonaws.com/doc/2006-03-01/">\n'
      + "<Object><Key>a&amp;b&lt;&#x20;&#233;&quot;&apos;&gt;</Key></Object><Quiet/></Delete>\n",
    );
    expect(tree?.children).toEqual([{ name: "Object", text: "", children: [leaf("Key", "a&b< \u00e9\"'>")] }, leaf("Quiet", "")]);
  });

  test("keeps the spaces of a text", () => {
    expect(parse("<K> a  b </K>")?.text).toBe(" a  b ");
  });

  test.each([
    ["a DTD", '<!DOCTYPE a [<!ENTITY x "y">]><a>&x;</a>'],
    ["an entity of its own", "<a>&x;</a>"],
    ["an inherited name as an entity", "<a>&toString;</a>"],
    ["a bare ampersand", "<a>a & b</a>"],
    ["a reference to no character", "<a>&#0;</a>"],
    ["a reference to a surrogate", "<a>&#xD800;</a>"],
    ["a reference past Unicode", "<a>&#x110000;</a>"],
    ["a comment", "<a><!-- x --></a>"],
    ["CDATA", "<a><![CDATA[x]]></a>"],
    ["a processing instruction", "<a><?x y?></a>"],
    ["an attribute", '<a b="c"></a>'],
    ["another namespace", '<a xmlns="urn:x"></a>'],
    ["a prefix", "<x:a></x:a>"],
    ["two roots", "<a></a><b></b>"],
    ["text beside elements", "<a>x<b></b></a>"],
    ["text after the root", "<a></a>x"],
    ["an unclosed element", "<a><b></b>"],
    ["crossed elements", "<a><b></a></b>"],
    ["an unfinished tag", "<a"],
    ["nothing", ""],
    ["too deep a tree", "<a><a><a><a><a></a></a></a></a></a>"],
    ["a control character", "<a>\u0001</a>"],
  ])("refuses %s", (_, text) => {
    expect(parse(text)).toBeNull();
  });

  test("refuses more elements than the caller allows, and bytes that are not UTF-8", () => {
    expect(parse("<a><b/><b/></a>", 3)).not.toBeNull();
    expect(parse("<a><b/><b/></a>", 2)).toBeNull();
    expect(parseXml(Uint8Array.of(0x3c, 0x61, 0x3e, 0xff, 0x3c, 0x2f, 0x61, 0x3e), 9)).toBeNull();
  });

  test("a record has each allowed child once", () => {
    const of = (text: string) => recordOf(parse(text)!, ["Key", "ETag"]);
    expect(of("<O><Key>a</Key></O>")).toEqual({ Key: "a" });
    expect(of("<O><Key>a</Key><Key>b</Key></O>")).toBeNull();
    expect(of("<O><Other>a</Other></O>")).toBeNull();
    expect(of("<O><Key><ETag/></Key></O>")).toBeNull();
  });

  test("writes text a parser reads back", () => {
    const text = `a&b<c>"d"'e'\u0001\n`;
    expect(element("K", "a\u0001<")).toBe("<K>a&#1;&#60;</K>");
    expect(parse(element("K", text))?.text).toBe(text);
  });
}
