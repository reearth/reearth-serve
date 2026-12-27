import type { UserCaller } from "../auth/types";
import { UnknownAccountError, type Tenancy } from "./port";

export function withServiceClients(backend: Tenancy<UserCaller>): Tenancy {
  return {
    async enter(caller, options) {
      if (caller?.kind === "service") throw new UnknownAccountError();
      return backend.enter(caller, options);
    },
  };
}
