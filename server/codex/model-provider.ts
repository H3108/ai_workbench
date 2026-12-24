import type { createWorkbench } from "../workbench/service";
import type { createThreadRegistry } from "./threads";
import type { Params } from "../../shared/contracts";

export type TaskWorkbench = Pick<
  ReturnType<typeof createWorkbench>,
  "gatewayModel" | "gatewayOptions" | "gatewayModels" | "isGatewayProvider"
>;

export async function applySelectedProvider(
  method: string,
  params: Params,
  workbench: TaskWorkbench,
  threads: ReturnType<typeof createThreadRegistry>,
) {
  if (method === "thread/start") Object.assign(params, workbench.gatewayOptions(params.model));
  if (
    ![
      "thread/resume",
      "thread/fork",
      "thread/compact/start",
      "review/start",
      "turn/start",
      "turn/steer",
      "thread/queue/add",
      "thread/queue/start",
      "thread/goal/set",
    ].includes(method) ||
    typeof params.threadId !== "string"
  )
    return;
  let provider = threads.get(params.threadId)?.modelProvider;
  if (!provider) provider = (await threads.read(params.threadId)).modelProvider;
  const gateway = workbench.gatewayModel();
  if ((gateway && provider !== gateway.id) || (!gateway && provider && workbench.isGatewayProvider(provider))) {
    throw new Error("模型连接已更改。请新建对话后继续。");
  }
  if (gateway && (method === "thread/resume" || method === "thread/fork")) {
    Object.assign(params, workbench.gatewayOptions());
    delete params.model;
  }
  if (gateway && method === "turn/start") {
    params.model = workbench.gatewayModel(params.model)!.model;
    const selectedEffort = params.effort;
    const catalog = typeof selectedEffort === "string" && selectedEffort ? await workbench.gatewayModels() : null;
    const model = catalog?.models.find(model => model.id === params.model);
    if (!model?.supportedReasoningEfforts?.some(level => level.reasoningEffort === selectedEffort)) {
      delete params.effort;
    }
  }
}
