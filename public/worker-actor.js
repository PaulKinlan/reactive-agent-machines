import { processActorTask } from "./lib/machines.js";

let boundActorId = "actor-unassigned";
/** @type {MessagePort | null} */
let channelPort = null;
/** @type {Set<string>} */
const faultedTaskIds = new Set();

self.addEventListener("message", (event) => {
  const data = event.data || {};
  if (data.type === "INIT_PORT" && event.ports && event.ports[0]) {
    boundActorId = String(data.actorId || boundActorId);
    channelPort = event.ports[0];
    const activePort = channelPort;
    activePort.onmessage = async (portEvent) => {
      const msg = portEvent.data || {};
      if (msg.type === "INJECT_FAULT") {
        const taskId = String(msg.taskId || "active-task");
        faultedTaskIds.add(taskId);
        activePort.postMessage({
          type: "ACTOR_FAULT",
          taskId,
          error: String(msg.reason || `Injected fault on ${boundActorId}`),
        });
        return;
      }
      if (msg.type !== "RUN_TASK" || !msg.task) return;

      const taskId = String(msg.task.id || "task");
      try {
        const result = await processActorTask(msg.task, boundActorId);
        if (faultedTaskIds.has(taskId)) {
          faultedTaskIds.delete(taskId);
          return;
        }
        activePort.postMessage({
          type: "TASK_RESULT",
          taskId,
          result,
        });
      } catch (err) {
        faultedTaskIds.delete(taskId);
        activePort.postMessage({
          type: "ACTOR_FAULT",
          taskId,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    };
  }
});
