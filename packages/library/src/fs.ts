import { access } from "node:fs/promises";

/** Whether anything is at `path`; unreadable counts as absent. */
export const pathExists = (path: string): Promise<boolean> => access(path).then(() => true, () => false);
