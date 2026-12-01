import { processActorTask } from "./lib/machines.js";

let boundActorId = "actor-unassigned";
let channelPort = null;

self.addEventListener("message", (event) => {
  const data = event.data || {};
  if (data.type === "INIT_PORT" && event.ports && event.ports[0]) {
    boundActorId = String(data.actorId || boundActorId);
    channelPort = event.ports[0];
    channelPort.onmessage = async (portEvent) => {
      const msg = portEvent.data || {};
      if (msg.type !== "RUN_TASK" || !msg.task) return;

      try {
        const result = await processActorTask(msg.task, boundActorId);
        channelPort.postMessage({
          type: "TASK_RESULT",
          taskId: msg.task.id,
          result,
        });
      } catch (err) {
        channelPort.postMessage({
          type: "ACTOR_FAULT",
          taskId: msg.task.id,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    };
  }
});
