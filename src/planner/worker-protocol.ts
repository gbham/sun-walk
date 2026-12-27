import {
  createWalkPlanner,
  type CityPackInfo,
  type SunLoopPlan,
  type SunLoopRequest,
  type SunMapSnapshot,
  type SunnyRoutePlan,
  type SunnyRouteRequest,
  type WalkPlanner,
} from './walk-planner';

export type PlannerWorkerRequest =
  | { id: number; type: 'load-pack'; packBuffer: ArrayBuffer }
  | { id: number; type: 'evaluate-sun-map'; timestampMs: number }
  | { id: number; type: 'plan-sunny-routes'; request: SunnyRouteRequest }
  | { id: number; type: 'plan-sun-loops'; request: SunLoopRequest };

export type PlannerWorkerResponse =
  | { id: number; ok: true; type: 'pack-loaded'; packInfo: CityPackInfo }
  | { id: number; ok: true; type: 'sun-map'; snapshot: SunMapSnapshot }
  | { id: number; ok: true; type: 'sunny-routes'; plan: SunnyRoutePlan }
  | { id: number; ok: true; type: 'sun-loops'; plan: SunLoopPlan }
  | { id: number; ok: false; error: string };

export function createPlannerWorkerHandler(): (
  request: PlannerWorkerRequest,
) => PlannerWorkerResponse {
  let planner: WalkPlanner | null = null;

  return (request: PlannerWorkerRequest): PlannerWorkerResponse => {
    try {
      switch (request.type) {
        case 'load-pack': {
          planner = createWalkPlanner(request.packBuffer);
          return {
            id: request.id,
            ok: true,
            type: 'pack-loaded',
            packInfo: planner.getPackInfo(),
          };
        }
        case 'evaluate-sun-map': {
          if (!planner) {
            return {
              id: request.id,
              ok: false,
              error: 'City Pack is not loaded yet',
            };
          }
          return {
            id: request.id,
            ok: true,
            type: 'sun-map',
            snapshot: planner.evaluateSunMap(request.timestampMs),
          };
        }
        case 'plan-sunny-routes': {
          if (!planner) {
            return {
              id: request.id,
              ok: false,
              error: 'City Pack is not loaded yet',
            };
          }
          return {
            id: request.id,
            ok: true,
            type: 'sunny-routes',
            plan: planner.planSunnyRoutes(request.request),
          };
        }
        case 'plan-sun-loops': {
          if (!planner) {
            return {
              id: request.id,
              ok: false,
              error: 'City Pack is not loaded yet',
            };
          }
          return {
            id: request.id,
            ok: true,
            type: 'sun-loops',
            plan: planner.planSunLoops(request.request),
          };
        }
      }
    } catch (err) {
      return {
        id: request.id,
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  };
}
