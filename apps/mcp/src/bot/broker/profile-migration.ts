import { lstatSync, renameSync } from "node:fs";
import { join } from "node:path";
import {
  isSystemChromeDefaultProfileDir,
  namedProfilesRootDir,
  profilePathIdentity,
  resolveNamedProfileDir,
} from "../profile-path.js";
import { ProfileBusyError, withProfileOperationGuard } from "../profile.js";

function profileEntry(path: string) {
  try {
    return lstatSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return null;
  }
}

/** Move the old named profile while both paths are free of broker and Chrome ownership. */
export async function migrateLegacyDefaultProfile(root = namedProfilesRootDir()): Promise<void> {
  const source = join(root, "default");
  if (profileEntry(source)?.isDirectory() !== true) return;

  // Validate the managed root before taking a lease on the reserved source name.
  if (isSystemChromeDefaultProfileDir(profilePathIdentity(root))) return;
  try {
    await withProfileOperationGuard(source, async () => {
      if (profileEntry(source)?.isDirectory() !== true) return;
      for (let suffix = 1; ; suffix += 1) {
        const name = suffix === 1 ? "default-legacy" : `default-legacy-${suffix}`;
        if (profileEntry(join(root, name)) !== null) continue;
        const target = resolveNamedProfileDir(name, { profilesRootDir: root });
        const moved = await withProfileOperationGuard(target, async () => {
          if (profileEntry(target) !== null) return false;
          renameSync(source, target);
          return true;
        });
        if (moved) return;
      }
    });
  } catch (error) {
    if (!(error instanceof ProfileBusyError)) throw error;
    // The reserved name remains unreachable until a later startup can move it.
  }
}
