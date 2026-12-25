export const testKeyRing = (active: string, ...kids: string[]) => JSON.stringify({
  active, keys: Object.fromEntries([active, ...kids].map((kid) => [kid, btoa(kid.padEnd(32, "."))])),
});
