import { inspect } from "node:util";
import { describe, expect, test } from "vitest";
import { parseS3Config } from "./config";

const complete = {
  OBJECT_STORE_ENDPOINT: "https://s3.example.com",
  OBJECT_STORE_ACCESS_KEY_ID: "key-id",
  OBJECT_STORE_SECRET_ACCESS_KEY: "hunter2",
  OBJECT_STORE_BUCKET: "files",
};
const parse = (overrides: Record<string, string | undefined> = {}) => parseS3Config({ ...complete, ...overrides });

describe("parseS3Config", () => {
  test("nothing set, or only empty values, means no object store", () => {
    expect(parseS3Config({ PORT: "8788" })).toBeNull();
    expect(parseS3Config({ OBJECT_STORE_ENDPOINT: "", OBJECT_STORE_BUCKET: "" })).toBeNull();
  });

  test("the four required values are enough", () => {
    const config = parse();
    expect(config).toMatchObject({
      endpoint: "https://s3.example.com",
      publicEndpoint: "https://s3.example.com",
      accessKeyId: "key-id",
      bucket: "files",
      region: "auto",
      pathStyle: true,
    });
    expect(config!.secretAccessKey.reveal()).toBe("hunter2");
  });

  test("optional values are read", () => {
    expect(
      parse({
        OBJECT_STORE_ENDPOINT: "http://store:9000/",
        OBJECT_STORE_ALLOW_HTTP: "true",
        OBJECT_STORE_PUBLIC_ENDPOINT: "https://files.example.com:8443",
        OBJECT_STORE_REGION: "ap-northeast-1",
        OBJECT_STORE_PATH_STYLE: "false",
      }),
    ).toMatchObject({
      endpoint: "http://store:9000",
      publicEndpoint: "https://files.example.com:8443",
      region: "ap-northeast-1",
      pathStyle: false,
    });
  });

  test("partial settings name every missing variable", () => {
    const missingAll = () => parseS3Config({ OBJECT_STORE_REGION: "auto" });
    for (const name of Object.keys(complete)) {
      expect(missingAll).toThrow(name);
      expect(() => parse({ [name]: "" })).toThrow(name);
    }
    expect(() => parse({ OBJECT_STORE_BUCKET: undefined })).not.toThrow("OBJECT_STORE_ENDPOINT");
  });

  test("an unknown name is refused without repeating its value", () => {
    const misspelled = () => parse({ OBJECT_STORE_PUBLIC_ENDPONT: "https://s3cr3t.example.com" });
    expect(misspelled).toThrow("OBJECT_STORE_PUBLIC_ENDPONT");
    expect(misspelled).not.toThrow("s3cr3t");
    expect(parse({ OBJECT_STORE_PUBLIC_ENDPONT: "" })).not.toBeNull();
  });

  test.each(["http://localhost:9000", "http://127.0.0.1:9000", "http://127.8.8.8", "http://[::1]:9000"])(
    "plain HTTP to the loopback host %s needs no opt-in",
    (endpoint) => {
      expect(parse({ OBJECT_STORE_ENDPOINT: endpoint })!.endpoint).toBe(endpoint);
    },
  );

  test.each(["OBJECT_STORE_ENDPOINT", "OBJECT_STORE_PUBLIC_ENDPOINT"])("%s over plain HTTP needs the opt-in", (name) => {
    for (const host of ["store:9000", "127.0.0.1.example.com", "localhost.example.com"]) {
      expect(() => parse({ [name]: `http://${host}` })).toThrow(`${name} must use https://`);
      expect(() => parse({ [name]: `http://${host}`, OBJECT_STORE_ALLOW_HTTP: "false" })).toThrow(name);
      expect(parse({ [name]: `http://${host}`, OBJECT_STORE_ALLOW_HTTP: "true" })).not.toBeNull();
    }
  });

  test.each([
    { name: "OBJECT_STORE_ENDPOINT", value: "s3cr3t" },
    { name: "OBJECT_STORE_ENDPOINT", value: "ftp://s3cr3t.example.com" },
    { name: "OBJECT_STORE_ENDPOINT", value: "https://user:s3cr3t@example.com" },
    { name: "OBJECT_STORE_ENDPOINT", value: "https://s3cr3t@example.com" },
    { name: "OBJECT_STORE_ENDPOINT", value: "https://example.com/s3cr3t" },
    { name: "OBJECT_STORE_ENDPOINT", value: "https://example.com?token=s3cr3t" },
    { name: "OBJECT_STORE_ENDPOINT", value: "https://example.com#s3cr3t" },
    { name: "OBJECT_STORE_PUBLIC_ENDPOINT", value: "https://user:s3cr3t@example.com" },
    { name: "OBJECT_STORE_ACCESS_KEY_ID", value: "s3cr3t\n" },
    { name: "OBJECT_STORE_SECRET_ACCESS_KEY", value: "s3cr3t s3cr3t" },
    { name: "OBJECT_STORE_REGION", value: "s3cr3t/us" },
    { name: "OBJECT_STORE_PATH_STYLE", value: "s3cr3t" },
    { name: "OBJECT_STORE_ALLOW_HTTP", value: "s3cr3t" },
    { name: "OBJECT_STORE_BUCKET", value: "s3cr3t/other" },
    { name: "OBJECT_STORE_BUCKET", value: "S3cr3t" },
    { name: "OBJECT_STORE_BUCKET", value: ".s3cr3t" },
    { name: "OBJECT_STORE_BUCKET", value: "s3cr3t".repeat(11) },
    { name: "OBJECT_STORE_BUCKET", value: "ab" },
  ])("$name=$value is refused without repeating the value", ({ name, value }) => {
    let message = "";
    try {
      parse({ [name]: value });
    } catch (e) {
      message = String(e);
    }
    expect(message).toContain(name);
    expect(message.toLowerCase()).not.toContain("s3cr3t");
  });

  test.each([
    { OBJECT_STORE_ENDPOINT: "http://localhost:9000" },
    { OBJECT_STORE_ENDPOINT: "https://192.0.2.1" },
    { OBJECT_STORE_PUBLIC_ENDPOINT: "https://[2001:db8::1]" },
    { OBJECT_STORE_BUCKET: "my.files" },
  ])("virtual-host style refuses %j, which path style accepts", (overrides) => {
    expect(parse(overrides)).not.toBeNull();
    expect(() => parse({ ...overrides, OBJECT_STORE_PATH_STYLE: "false" })).toThrow(Object.keys(overrides)[0]);
  });

  test("printing the configuration does not show the secret", () => {
    const config = parse();
    expect(inspect(config, { depth: 10, showHidden: true })).not.toContain("hunter2");
    expect(JSON.stringify(config)).not.toContain("hunter2");
  });
});
