import { execFileSync } from "child_process";

// Maximum length of a Unix username on Linux is 32 characters.
export const MAX_UNIX_USERNAME_LENGTH = 32;

// Create the system user if it doesn't already exist. Returns true when the
// user was created and false when it already existed. Using --system and
// --no-create-home keeps the user minimal.
export function ensureUnixUser(username: string): boolean {
  try {
    execFileSync("useradd", ["--system", "--no-create-home", username], { stdio: "pipe" });
    return true;
  } catch (error) {
    // useradd exits with code 9 when the user already exists; treat that as success.
    const exitCode = (error as NodeJS.ErrnoException & { status?: number }).status;
    if (exitCode !== 9) {
      throw error;
    }
    return false;
  }
}

// Delete the system user. Returns true when the user was removed and false when
// it did not exist.
export function removeUnixUser(username: string): boolean {
  try {
    execFileSync("userdel", [username], { stdio: "pipe" });
    return true;
  } catch (error) {
    // userdel exits with code 6 when the user doesn't exist; treat that as success.
    const exitCode = (error as NodeJS.ErrnoException & { status?: number }).status;
    if (exitCode !== 6) {
      throw error;
    }
    return false;
  }
}

export function findUnixUserIds(username: string): { uid: number; gid: number } | null {
  try {
    const uid = parseInt(execFileSync("id", ["-u", username], { stdio: "pipe" }).toString().trim(), 10);
    const gid = parseInt(execFileSync("id", ["-g", username], { stdio: "pipe" }).toString().trim(), 10);
    return { uid, gid };
  } catch (error) {
    // id exits with code 1 when the user does not exist.
    if ((error as NodeJS.ErrnoException & { status?: number }).status === 1) {
      return null;
    }
    throw error;
  }
}

export function getUnixUserIds(username: string): { uid: number; gid: number } {
  const ids = findUnixUserIds(username);
  if (ids === null) {
    throw new Error(`User "${username}" not found — requires the Docker container environment`);
  }
  return ids;
}
