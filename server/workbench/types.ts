export type Rpc = (method: string, params: Record<string, unknown>) => Promise<any>;
import type { VerificationDetails } from "../../shared/operations";
export type { VerificationDetails };
export type VerificationOutcome = Pick<VerificationDetails, "httpStatus" | "modelId" | "reason"> & {
  state: "ready" | "timeout" | "failed";
};
