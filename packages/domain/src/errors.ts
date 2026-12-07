/** The message of anything thrown. `Error`s give their message; anything else (an execa
 * result, a string, a rejected non-Error) is stringified instead of reading as `undefined`. */
export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
