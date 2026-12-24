import { run } from "./scheduler";

// As the first process of a container, Node would ignore the signal.
process.once("SIGTERM", () => process.exit(0));
await run(process.argv.slice(2), process.env);
