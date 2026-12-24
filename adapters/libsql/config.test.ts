import { inspect } from "node:util";
import { describe, expect, test } from "vitest";
import { parseLibsqlConfig } from "./config";

const remote = { DATABASE_URL: "https://db.example.com", DATABASE_AUTH_TOKEN: "test-token" };

describe("parseLibsqlConfig", () => {
  test("is off when nothing is set, and an empty value counts as unset", () => {
    expect(parseLibsqlConfig({ SQLITE_PATH: "./serve.sqlite" })).toBeNull();
    expect(parseLibsqlConfig({ DATABASE_URL: "", DATABASE_AUTH_TOKEN: "" })).toBeNull();
  });

  test("reads the server and the token", () => {
    const config = parseLibsqlConfig({ ...remote, DATABASE_URL: "https://db.example.com:8443/", SQLITE_PATH: "" });
    expect(config?.origin).toBe("https://db.example.com:8443");
    expect(config?.authToken?.reveal()).toBe("test-token");
  });

  test.each(["http://localhost:8080", "http://127.0.0.1:8080", "http://[::1]:8080"])(
    "%s needs neither the http flag nor a token",
    (DATABASE_URL) => {
      expect(parseLibsqlConfig({ DATABASE_URL })).toEqual({ origin: DATABASE_URL, authToken: null });
    },
  );

  test("plain http elsewhere needs the flag, and still a token", () => {
    const url = { DATABASE_URL: "http://sqld:8080" };
    expect(() => parseLibsqlConfig({ ...remote, ...url })).toThrow(/https:\/\/.*DATABASE_ALLOW_HTTP/);
    expect(() => parseLibsqlConfig({ ...remote, ...url, DATABASE_ALLOW_HTTP: "false" })).toThrow(/DATABASE_ALLOW_HTTP/);
    expect(() => parseLibsqlConfig({ ...url, DATABASE_ALLOW_HTTP: "true" })).toThrow(/DATABASE_AUTH_TOKEN/);
    expect(parseLibsqlConfig({ ...remote, ...url, DATABASE_ALLOW_HTTP: "true" })?.origin).toBe("http://sqld:8080");
  });

  test.each([
    [{ DATABASE_AUTH_TOKEN: "test-token" }, /DATABASE_AUTH_TOKEN needs DATABASE_URL/],
    [{ DATABASE_ALLOW_HTTP: "true" }, /DATABASE_ALLOW_HTTP needs DATABASE_URL/],
    [{ ...remote, SQLITE_PATH: ":memory:" }, /only one of DATABASE_URL and SQLITE_PATH/],
    [{ ...remote, DATABASE_ALLOW_HTTP: "yes" }, /DATABASE_ALLOW_HTTP must be "true" or "false"/],
    [{ DATABASE_URL: "https://db.example.com" }, /needs DATABASE_AUTH_TOKEN/],
  ])("refuses %o", (env, message) => {
    expect(() => parseLibsqlConfig(env)).toThrow(message);
  });

  test.each([
    "sqld-hunter2",
    "postgres://hunter2@db.example.com/serve",
    "https://user:hunter2@db.example.com",
    "https://hunter2@db.example.com",
    "https://db.example.com/?authToken=hunter2",
    "https://db.example.com/hunter2",
    "https://db.example.com/#hunter2",
  ])("refuses the URL %s without repeating it", (DATABASE_URL) => {
    expect(() => parseLibsqlConfig({ ...remote, DATABASE_URL })).toThrow(
      expect.objectContaining({ message: expect.not.stringContaining("hunter2") }),
    );
  });

  test("a token that no header can carry is refused without repeating it", () => {
    expect(() => parseLibsqlConfig({ ...remote, DATABASE_AUTH_TOKEN: "hunter2\n" })).toThrow(
      expect.objectContaining({ message: "DATABASE_AUTH_TOKEN must be printable ASCII without spaces" }),
    );
  });

  test("the token does not show when the config is logged", () => {
    const config = parseLibsqlConfig(remote);
    expect(inspect(config) + JSON.stringify(config)).not.toContain("test-token");
  });
});
