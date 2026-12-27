import {
  createPlannerWorkerHandler,
  type PlannerWorkerRequest,
} from './worker-protocol';

const handleMessage = createPlannerWorkerHandler();

self.onmessage = (event: MessageEvent<PlannerWorkerRequest>) => {
  const response = handleMessage(event.data);
  self.postMessage(response);
};
