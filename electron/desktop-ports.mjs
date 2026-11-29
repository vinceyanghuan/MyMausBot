import os from "node:os";
import path from "node:path";
import { localClient } from "./local-client.mjs";

/** Preserve existing local integrations on the normal workspace. Only an explicit alternate workspace gets QA ports. */
const otherWorkspace = localClient && process.env.OMB_DATA_DIR &&
  path.resolve(process.env.OMB_DATA_DIR) !== path.join(os.homedir(), ".openmausbot");
export const DESKTOP_PORTS = Object.freeze(otherWorkspace ? [19799, 29799, 39799] : [8799, 18799, 28799]);
