// The API client: every function of client.ts, backed by the daemon.
//
//   import { api } from "../api";
//   const board = await api.board(slug);
import { api as realApi, ApiError, type Api } from "./client";

export { ApiError };
export { pageParam } from "./client";
export type { Api, CommentDraft, LaunchTaskInput, OpenScreenInput, SendTarget } from "./client";

export const api: Api = realApi;

/** A readable message from anything thrown by an API call. */
export function errorMessage(err: unknown): string {
  if (err instanceof ApiError) return err.message;
  if (err instanceof Error) return err.message;
  if (typeof err === "string") return err;
  return "Something went wrong";
}
