import { BILLING_MESSAGE } from "../api-lane/adapters/shared.js";
import type { LaneEvent } from "../core/types.js";
import { listOtherProviders, providerOf } from "../runtime/second-opinion.js";
import { ACCOUNTS, type Account } from "./login.js";
import type { MenuItem } from "./menu.js";

export type AccountProblem = "limit" | "signed_out";
export type AccountFailure = Pick<Extract<LaneEvent, { type: "error" }>, "message" | "code">;
export type WayOut = { type: "switch"; lane: string } | { type: "sign_in"; account: Account };

const LIMIT_CODES: ReadonlySet<string> = new Set(["cli_usage_limit", "http_402", "http_429"]);
const SIGNED_OUT_CODES: ReadonlySet<string> = new Set(["cli_auth_required", "missing_api_key", "http_401"]);

export function findAccountProblem({ message, code = "" }: AccountFailure): AccountProblem | undefined {
  if (SIGNED_OUT_CODES.has(code)) return "signed_out";
  if (LIMIT_CODES.has(code) || BILLING_MESSAGE.test(message)) return "limit";
  return undefined;
}

export interface WayOutMenu {
  title: string;
  items: MenuItem<WayOut | undefined>[];
}

export function offerWaysOut(
  problem: AccountProblem,
  { lane, ready }: { lane: string; ready: readonly string[] },
): WayOutMenu | undefined {
  const name = providerOf(lane) ?? lane;
  const account = problem === "signed_out" ? ACCOUNTS.find((candidate) => candidate.lane === lane) : undefined;
  const ways: MenuItem<WayOut>[] = [
    ...(account
      ? [
          {
            value: { type: "sign_in" as const, account },
            label: account.type === "key" ? "Enter a key" : `Sign in to ${name}`,
            detail: "then this work continues",
          },
        ]
      : []),
    ...listOtherProviders(ready, lane).map((other) => ({
      value: { type: "switch" as const, lane: other },
      label: `Continue with ${providerOf(other)}`,
      detail: "it gets a summary of the conversation and picks up here",
    })),
  ];
  if (ways.length === 0) return undefined;
  return {
    title: problem === "limit" ? `${name} has reached its limit` : `${name} needs you to sign in`,
    items: [...ways, { value: undefined, label: "Not now", detail: "the conversation stays as it is" }],
  };
}
