import type { RawFetch } from "../../core/compat/upstream-client";

export const rawFetch: RawFetch = (url, init) => fetch(url, { ...init, redirect: "manual", encodeResponseBody: "manual" });
