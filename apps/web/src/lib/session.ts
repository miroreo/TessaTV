import { api, errorMessage } from "./api.js";

/** POSTs credentials to an auth endpoint; returns an error message, or null on success. */
export async function submitCredentials(
  url: "/api/auth/setup" | "/api/auth/login",
  username: string,
  password: string,
): Promise<string | null> {
  try {
    await api<unknown>(fetch, url, { method: "POST", body: JSON.stringify({ username, password }) });
    return null;
  } catch (cause) {
    return errorMessage(cause);
  }
}
