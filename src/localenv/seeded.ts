// The sign-ins a local seed made: the localenv prompt has the seed create `<role>@vibeboard.test` with a password from
// an env var in localEnv.env (SEED_ADMIN_PASSWORD, or ADMIN_PASSWORD as flows read it). After a seed succeeds,
// vibeboard saves those as the roles' sign-ins when the owner has none yet, so nobody copies passwords out of
// vibeboard.config.json by hand.
import type { Account } from "../shared/types.ts";
import { accountEnvNames } from "../runner/accounts.ts";
import { seedEmail } from "../shared/seed.ts";

export interface SeededAccount {
  role: string;
  email: string;
  password: string;
}

/**
 * The account the seed made for each role, read from the env it ran with: the password from SEED_<ROLE>_PASSWORD or
 * <ROLE>_PASSWORD, the email from SEED_<ROLE>_EMAIL or <ROLE>_EMAIL, else <role>@vibeboard.test. A role without a
 * password there is left out (its seed made the password some other way). Only roles whose saved sign-in lacks an
 * email or password: a complete one is the owner's choice and stays.
 */
export function seededAccounts(roles: string[], env: Record<string, string>, saved: Pick<Account, "id" | "email" | "hasPassword">[]): SeededAccount[] {
  const out: SeededAccount[] = [];
  for (const role of roles) {
    const have = saved.find((a) => a.id === role);
    if (have?.email && have.hasPassword) continue;
    const names = accountEnvNames(role);
    const password = env[`SEED_${names.password}`] || env[names.password];
    if (!password || /\s/.test(password)) continue;
    const email = env[`SEED_${names.email}`] || env[names.email] || seedEmail(role);
    out.push({ role, email, password });
  }
  return out;
}
