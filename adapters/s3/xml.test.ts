import { describe, expect, test } from "vitest";
import { completeUploadBody, errorCode, listResult } from "./xml";

const list = (key: string, extra = "") =>
  listResult(`<ListBucketResult>${extra}<Contents><Key>${key}</Key><Size>1</Size></Contents></ListBucketResult>`).keys[0];

describe("list results", () => {
  test("named and numeric entities are decoded once", () => {
    expect(list("a&amp;b&lt;&gt;&quot;&apos;&#39;&#x1F5FA;&amp;lt;")).toBe("a&b<>\"''🗺&lt;");
  });

  test("keys are URL-decoded only when the store says it encoded them", () => {
    expect(list("a+b%2Bc%20d", "<EncodingType>url</EncodingType>")).toBe("a b+c d");
    expect(list("a+b%2Bc%20d")).toBe("a+b%2Bc%20d");
  });
});

test("a malformed listing is read in linear time", () => {
  const started = performance.now();
  listResult("<Contents><Key>a</Key>".repeat(50_000));
  listResult("<Contents>".repeat(100_000));
  listResult("<Key>".repeat(200_000));
  expect(performance.now() - started).toBeLessThan(2000);
});

test("an error code is kept only when it is a plain identifier", () => {
  expect(errorCode("<Error><Code>AccessDenied</Code></Error>")).toBe("AccessDenied");
  expect(errorCode("<Error><Code>key id: abc</Code></Error>")).toBeUndefined();
  expect(errorCode(`<Error><Code>${"a".repeat(65)}</Code></Error>`)).toBeUndefined();
  expect(errorCode("<html>502 Bad Gateway</html>")).toBeUndefined();
});

test("a part's etag cannot add markup to the complete request", () => {
  const body = completeUploadBody([{ partNumber: 1, etag: '"a"</ETag><ETag>&' }]);
  expect(body.match(/<ETag>/g)).toHaveLength(1);
  expect(body).toContain("<ETag>&#34;a&#34;&#60;/ETag&#62;&#60;ETag&#62;&#38;</ETag>");
});
