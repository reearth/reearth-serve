import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { Hono } from "hono";
import { logged, noteRoute, parseRequestLog } from "./log";
import { currentTimes, waiting } from "./times";

let now = 0;
let lines: Record<string, unknown>[];
const gate = () => {
  let open!: () => void;
  const opened = new Promise<void>((resolve) => { open = resolve; });
  return { open, opened };
};
const settled = () => new Promise((resolve) => setImmediate(resolve));

beforeEach(() => {
  now = 1_000;
  lines = [];
  vi.spyOn(performance, "now").mockImplementation(() => now);
  vi.spyOn(console, "log").mockImplementation((line: string) => { lines.push(JSON.parse(line)); });
});
afterEach(() => { vi.restoreAllMocks(); });

const taking = (ms: number) => async () => { now += ms; };

describe("the times of a request", () => {
  test("each kind of call has its number and its time", async () => {
    await logged({ method: "GET" }, async () => {
      await waiting("db", taking(30));
      await waiting("db", taking(20));
      await waiting("store", taking(5));
      now += 7;
      return new Response("ok");
    });
    expect(lines).toEqual([{
      event: "request", surface: "none", route: "none", method: "GET", status: "2xx", ms: 62,
      db: { calls: 2, ms: 50 }, store: { calls: 1, ms: 5 }, kv: { calls: 0, ms: 0 }, queue: { calls: 0, ms: 0 },
    }]);
  });

  test("calls that overlap count their common time once", async () => {
    const [first, second] = [gate(), gate()];
    const answer = logged({ method: "GET" }, async () => {
      await Promise.all([waiting("db", () => first.opened), waiting("db", () => second.opened)]);
      return new Response();
    });
    now += 10;
    first.open();
    await settled();
    now += 15;
    second.open();
    await answer;
    expect(lines[0]).toMatchObject({ ms: 25, db: { calls: 2, ms: 25 } });
  });

  test("a call that is still open when the headers are ready counts until then", async () => {
    const late = gate();
    await logged({ method: "GET" }, async () => {
      void waiting("kv", () => late.opened);
      now += 12;
      return new Response();
    });
    now += 500;
    late.open();
    await settled();
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ ms: 12, kv: { calls: 1, ms: 12 } });
  });

  test("a call that fails counts, and its error goes on", async () => {
    await expect(logged({ method: "GET" }, async () => {
      await waiting("store", async () => { now += 9; throw new Error("zqmark is gone"); });
      return new Response();
    })).rejects.toThrow("zqmark is gone");
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ status: "5xx", store: { calls: 1, ms: 9 } });
    expect(JSON.stringify(lines)).not.toContain("zqmark");
  });

  test("the time of a call that fails ends when it fails", async () => {
    await logged({ method: "GET" }, async () => {
      await waiting("directory.me", async () => { now += 30; throw new Error("refused"); }).catch(() => {});
      now += 100;
      return new Response();
    });
    expect(lines[0]).toMatchObject({ ms: 130, directory: { me: { calls: 1, ms: 30 } } });
  });

  test("two requests at once keep their calls apart", async () => {
    const [one, two] = [gate(), gate()];
    const first = logged({ method: "GET" }, async () => { await waiting("db", () => one.opened); return new Response(); });
    const second = logged({ method: "PUT" }, async () => {
      await waiting("store", () => two.opened);
      await waiting("store", taking(1));
      return new Response();
    });
    now += 40;
    two.open();
    await second;
    now += 60;
    one.open();
    await first;
    expect(lines).toMatchObject([
      { method: "PUT", ms: 41, db: { calls: 0 }, store: { calls: 2, ms: 41 } },
      { method: "GET", ms: 101, db: { calls: 1, ms: 101 }, store: { calls: 0 } },
    ]);
  });

  test("a call outside a request only runs", async () => {
    expect(await waiting("db", async () => "row")).toBe("row");
    expect(currentTimes()).toBeUndefined();
    expect(lines).toEqual([]);
  });
});

describe("the words of a line", () => {
  test("the calls to a directory are there when there were any, each under its name", async () => {
    await logged({ method: "GET" }, async () => {
      await waiting("directory.list", taking(200));
      await waiting("directory.check", taking(150));
      return new Response();
    });
    expect(lines[0].directory).toEqual({ list: { calls: 1, ms: 200 }, check: { calls: 1, ms: 150 } });
    await logged({ method: "GET" }, () => new Response());
    expect(lines[1]).not.toHaveProperty("directory");
  });

  test.each<[string | undefined, string | undefined]>([
    ...["WNAM", "ENAM", "WEUR", "EEUR", "APAC", "OC"].map((code): [string, string] => [code, code]), ["apac", undefined], ["zqmark", undefined], [undefined, undefined],
  ])("the region %s of the database becomes %s", async (region, word) => {
    await logged({ method: "GET" }, () => { currentTimes()!.databaseIn(region); return new Response(); });
    expect(lines[0].dbRegion).toBe(word);
  });

  test("the first region stays", async () => {
    await logged({ method: "GET" }, () => {
      for (const region of ["APAC", undefined, "WEUR"]) currentTimes()!.databaseIn(region);
      return new Response();
    });
    expect(lines[0].dbRegion).toBe("APAC");
  });

  test("the route is its pattern, and an app that hands a request on does not replace it", async () => {
    const inner = new Hono();
    inner.use("*", noteRoute("site"));
    inner.get("/files/:id/:path{.+}", (c) => c.text("file"));
    const outer = new Hono();
    outer.use("*", noteRoute("api"));
    outer.use("/hosted/*", (c) => Promise.resolve(inner.fetch(new Request(new URL("/files/zqmark/zqmark.txt", c.req.url)))));
    outer.use("/private/*", async (c) => c.text("no", 401));
    outer.get("/private/:id", (c) => c.text("secret"));
    outer.get("/assets/:id", (c) => c.text("asset"));
    outer.get("/broken/:id", () => { throw new Error("zqmark"); });
    outer.onError((_err, c) => c.text("error", 500));

    for (const path of ["/hosted/x", "/private/zqmark", "/assets/zqmark", "/broken/zqmark", "/zqmark"]) {
      await logged({ method: "GET" }, () => outer.request(path));
    }
    expect(lines.map(({ surface, route, status }) => [surface, route, status])).toEqual([
      ["site", "/files/:id/:path{.+}", "2xx"],
      ["api", "/private/*", "4xx"],
      ["api", "/assets/:id", "2xx"],
      ["api", "/broken/:id", "5xx"],
      ["api", "/*", "4xx"],
    ]);
    expect(JSON.stringify(lines)).not.toContain("zqmark");
  });

  test.each([["GET", "GET"], ["ZQMARK", "other"], ["get", "other"]])("the method %s is logged as %s", async (method, word) => {
    await logged({ method }, () => new Response());
    expect(lines[0].method).toBe(word);
  });

  test.each([["SIN", "SIN"], ["sin", undefined], ["zqmark", undefined], [{ zqmark: 1 }, undefined], [undefined, undefined]])("the location %j is logged as %s", async (location, word) => {
    await logged({ method: "GET", location }, () => new Response());
    expect(lines[0].at).toBe(word);
  });
});

test("a line that cannot be written does not cost the answer", async () => {
  vi.mocked(console.log).mockImplementation(() => { throw new Error("no output"); });
  expect(await (await logged({ method: "GET" }, () => new Response("ok"))).text()).toBe("ok");
});

test("REQUEST_LOG is on, unset or an error", () => {
  expect(parseRequestLog(undefined)).toBe(false);
  expect(parseRequestLog("true")).toBe(true);
  for (const value of ["", "false", "1", "TRUE", true]) expect(() => parseRequestLog(value)).toThrow("REQUEST_LOG");
});
